/**
 * Stripe Webhook Handler - Process Stripe events for contributions and refunds
 */

import * as admin from "firebase-admin";
import Stripe from "stripe";
import {
  ContributionLog,
  UserAccountingStats,
  UserContribution,
} from "./types";
import {
  provisionUserKey,
  addFundsToUserKey,
} from "./openRouterKeyManager";

/**
 * Get Stripe client (lazy initialization)
 * @return {Stripe} Initialized Stripe client
 */
function getStripeClient(): Stripe {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeSecretKey) {
    throw new Error("STRIPE_SECRET_KEY not configured");
  }
  return new Stripe(stripeSecretKey, {
    apiVersion: "2025-11-17.clover",
  });
}

/**
 * Handle Stripe webhook events
 * CRITICAL: Always verify webhook signature before processing
 *
 * @param {string|Buffer} rawBody - Raw request body
 * @param {string} signature - Stripe-Signature header value
 * @return {Promise} result
 */
export async function handleStripeWebhook(
  rawBody: string | Buffer,
  signature: string
): Promise<{success: boolean; message: string}> {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new Error("STRIPE_WEBHOOK_SECRET not configured");
  }

  let event: Stripe.Event;

  try {
    // Verify webhook signature (CRITICAL FOR SECURITY)
    const stripe = getStripeClient();
    event = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      webhookSecret
    );
  } catch (err: any) {
    console.error("Webhook signature verification failed:", err.message);
    throw new Error(`Webhook signature verification failed: ${err.message}`);
  }

  console.log(`Received Stripe webhook: ${event.type}`);

  // Handle different event types
  try {
    switch (event.type) {
    case "checkout.session.completed":
      return await handleCheckoutCompleted(event);

    case "charge.refunded":
      return await handleChargeRefunded(event);

    default:
      console.log(`Unhandled event type: ${event.type}`);
      return {
        success: true,
        message: `Unhandled event type: ${event.type}`,
      };
    }
  } catch (error: any) {
    console.error(`Error processing webhook ${event.type}:`, error);
    throw error;
  }
}

/**
 * Get or create Firebase user by email
 * Used to link Stripe payments to Firebase Auth users
 * @param {string} email - User's email from Stripe
 * @return {Promise<string>} Firebase user ID
 */
async function getOrCreateUserByEmail(email: string): Promise<string> {
  try {
    // Try to get existing user
    const existingUser = await admin.auth().getUserByEmail(email);
    console.log(`Found existing Firebase user: ${existingUser.uid} for ${email}`);
    return existingUser.uid;
  } catch (error: any) {
    // User doesn't exist - create them
    if (error.code === "auth/user-not-found") {
      const newUser = await admin.auth().createUser({
        email,
        emailVerified: true, // They verified by paying with this email
      });
      console.log(`Created new Firebase user: ${newUser.uid} for ${email}`);
      return newUser.uid;
    }
    throw error;
  }
}

/**
 * Handle successful checkout completion
 * Creates/links Firebase user, provisions OpenRouter key, logs contribution
 * @param {Stripe.Event} event - Stripe event
 * @return {Promise} result
 */
async function handleCheckoutCompleted(
  event: Stripe.Event
): Promise<{success: boolean; message: string}> {
  const session = event.data.object as Stripe.Checkout.Session;

  // Extract contribution details
  const amountTotal = session.amount_total || 0;
  const amountGrossUSD = amountTotal / 100; // What user paid
  const paymentIntentId = session.payment_intent as string;
  const sessionId = session.id;

  // Calculate Stripe fee (2.9% + $0.30 for US cards)
  // This is what Stripe takes from each transaction
  const stripeFeeUSD = (amountGrossUSD * 0.029) + 0.30;
  const afterStripeFee = amountGrossUSD - stripeFeeUSD;

  // Calculate OpenRouter tax (3% Maryland sales tax)
  // OpenRouter charges this when we fund our provisioning account
  const openRouterTaxRate = 0.03;
  const openRouterTaxUSD = afterStripeFee * openRouterTaxRate;
  const amountNetUSD = afterStripeFee - openRouterTaxUSD; // What's actually available

  // Get customer email from Stripe - this is our primary identifier
  const customerEmail = session.customer_email ||
    session.customer_details?.email;

  if (!customerEmail) {
    console.error("No customer email in Stripe session:", sessionId);
    throw new Error("Customer email required for payment processing");
  }

  // Get or create Firebase user for this email
  const userId = await getOrCreateUserByEmail(customerEmail);

  const msg = `Checkout completed: $${amountGrossUSD.toFixed(2)} gross, ` +
    `$${stripeFeeUSD.toFixed(2)} Stripe fee, $${openRouterTaxUSD.toFixed(2)} OR tax, ` +
    `$${amountNetUSD.toFixed(2)} net from ${customerEmail} (uid: ${userId})`;
  console.log(msg);

  const db = admin.firestore();
  const batch = db.batch();
  const timestamp = admin.firestore.Timestamp.now();

  // Generate contribution ID
  const contributionId = db.collection("_").doc().id;

  // 1. Create contribution log in system/accounting/contributions
  // Store both gross (what user paid) and net (what's available) for transparency
  const contributionLog: ContributionLog = {
    contributionId,
    userId,
    email: customerEmail,
    amount: amountNetUSD, // Net amount (after all fees)
    amountGross: amountGrossUSD, // What user actually paid
    stripeFee: stripeFeeUSD, // Stripe's processing fee
    openRouterTax: openRouterTaxUSD, // OpenRouter's MD sales tax
    stripePaymentId: paymentIntentId,
    stripeSessionId: sessionId,
    timestamp,
    status: "completed",
  };

  const contribPath = "system/accounting/contributions/" +
    contributionId;
  const contributionRef = db.doc(contribPath);
  batch.set(contributionRef, contributionLog);

  // 2. Update system accounting (increment virtual pool and
  // total contributions) - use NET amount
  const systemAccountingRef = db.doc("system/accounting");
  batch.update(systemAccountingRef, {
    virtualStripePool: admin.firestore.FieldValue.increment(amountNetUSD),
    totalContributions: admin.firestore.FieldValue.increment(amountNetUSD),
    totalStripeFees: admin.firestore.FieldValue.increment(stripeFeeUSD),
    totalOpenRouterTax: admin.firestore.FieldValue.increment(openRouterTaxUSD),
    updatedAt: timestamp,
  });

  // 3. Create user contribution record with fee transparency
  const userContribution: UserContribution = {
    contributionId,
    amount: amountNetUSD, // Net amount credited
    amountGross: amountGrossUSD, // What they paid
    stripeFee: stripeFeeUSD, // Stripe fee deducted
    openRouterTax: openRouterTaxUSD, // OR tax deducted
    timestamp,
    status: "completed",
  };

  const userContribPath = "users/" + userId +
    "/contributions/" + contributionId;
  const userContributionRef = db.doc(userContribPath);
  batch.set(userContributionRef, userContribution);

  // 4. Update user stats with detailed fee tracking
  const userStatsRef = db.doc(`users/${userId}/accounting/stats`);
  const userStatsDoc = await userStatsRef.get();

  if (userStatsDoc.exists) {
    const currentStats = userStatsDoc.data() as UserAccountingStats;
    // Track both gross (what they paid) and net (what's available)
    const newTotalGross = (currentStats.totalContributionsGross || 0) + amountGrossUSD;
    const newTotalStripeFees = (currentStats.totalStripeFees || 0) + stripeFeeUSD;
    const newTotalORTax = (currentStats.totalOpenRouterTax || 0) + openRouterTaxUSD;
    const newTotalContributions = (currentStats.totalContributions || 0) + amountNetUSD;
    const newImpact = newTotalContributions - (currentStats.totalCosts || 0);

    batch.update(userStatsRef, {
      totalContributions: newTotalContributions, // Net amount
      totalContributionsGross: newTotalGross, // What they actually paid
      totalStripeFees: newTotalStripeFees, // Total Stripe fees
      totalOpenRouterTax: newTotalORTax, // Total OR tax
      contributionCount: admin.firestore.FieldValue.increment(1),
      lastContributionAt: timestamp,
      impact: newImpact,
    });
  } else {
    // Initialize stats if they don't exist
    const newStats: UserAccountingStats = {
      totalContributions: amountNetUSD, // Net amount
      totalContributionsGross: amountGrossUSD, // What they paid
      totalStripeFees: stripeFeeUSD, // Stripe fees
      totalOpenRouterTax: openRouterTaxUSD, // OR tax
      contributionCount: 1,
      lastContributionAt: timestamp,
      totalCosts: 0,
      impact: amountNetUSD, // Positive because no costs yet
      lastCostUpdate: timestamp,
      totalAiUsage: 0, // No AI usage yet at contribution time
    };
    batch.set(userStatsRef, newStats);
  }

  // Commit all changes
  await batch.commit();

  // Save history point to show contribution in sparkline
  const accountingDoc = await systemAccountingRef.get();
  const accounting = accountingDoc.data();
  if (accounting) {
    const openRouterBalance = accounting.openRouterBalance || 0;
    const newVirtualPool = (accounting.virtualStripePool || 0) + amountNetUSD;
    const adjustment = accounting.balanceAdjustment || 0;
    const pledged = accounting.paypalPledged || 0;
    const displayBalance = openRouterBalance + newVirtualPool +
      adjustment + pledged;

    const historyId = timestamp.toDate().toISOString();
    await db.doc(`system/accounting/history/${historyId}`).set({
      timestamp,
      displayBalance,
      openRouterBalance,
      virtualStripePool: newVirtualPool,
      totalSpent: accounting.totalSpent || 0,
      active: true,
    });
    console.log(`Saved history point: $${displayBalance.toFixed(2)}`);
  }

  // 5. Provision or add funds to user's OpenRouter key
  // Use NET amount (after Stripe fee) - this is true pay-for-what-you-use
  if (userId !== "anonymous") {
    try {
      // Check if user already has an OpenRouter key
      const userKeyDoc = await db
        .doc(`users/${userId}/openRouter/keyInfo`)
        .get();

      if (userKeyDoc.exists) {
        // User has a key - add funds to it (NET amount)
        const result = await addFundsToUserKey(userId, amountNetUSD);
        console.log(
          `Added $${amountNetUSD.toFixed(2)} (net) to user ${userId} OR key. ` +
          `New balance: $${result.balance.toFixed(2)}`
        );
      } else {
        // User doesn't have a key - provision one (NET amount)
        const keyInfo = await provisionUserKey(userId, amountNetUSD);
        console.log(
          `Provisioned new OR key for user ${userId}: ${keyInfo.keyLabel}`
        );
      }
    } catch (orError: any) {
      // Log error but don't fail the webhook - Stripe payment still succeeded
      console.error(
        `Failed to provision/fund OR key for user ${userId}:`,
        orError.message
      );
      // TODO: Queue for retry or manual intervention
    }
  }

  const logMsg = "✅ Contribution processed: $" +
    amountGrossUSD.toFixed(2) + " gross ($" + amountNetUSD.toFixed(2) +
    " net) from " + userId;
  console.log(logMsg);

  return {
    success: true,
    message: `Contribution of $${amountGrossUSD.toFixed(2)} recorded ` +
      `($${amountNetUSD.toFixed(2)} after fees)`,
  };
}

/**
 * Handle charge refund
 * Decrements virtual Stripe pool and updates contribution status
 * @param {Stripe.Event} event - Stripe event
 * @return {Promise} result
 */
async function handleChargeRefunded(
  event: Stripe.Event
): Promise<{success: boolean; message: string}> {
  const charge = event.data.object as Stripe.Charge;

  const amountRefunded = charge.amount_refunded || 0;
  const amountUSD = amountRefunded / 100;
  const paymentIntentId = charge.payment_intent as string;

  const refundMsg = `Charge refunded: $${amountUSD.toFixed(2)} ` +
    `(payment: ${paymentIntentId})`;
  console.log(refundMsg);

  const db = admin.firestore();
  const timestamp = admin.firestore.Timestamp.now();

  // Find the contribution by payment intent ID
  const contributionsSnapshot = await db
    .collection("system/accounting/contributions")
    .where("stripePaymentId", "==", paymentIntentId)
    .limit(1)
    .get();

  if (contributionsSnapshot.empty) {
    const warnMsg = "No contribution found for payment intent";
    console.warn(`${warnMsg}: ${paymentIntentId}`);
    return {
      success: false,
      message: `${warnMsg}: ${paymentIntentId}`,
    };
  }

  const contributionDoc = contributionsSnapshot.docs[0];
  const contribution = contributionDoc.data() as ContributionLog;
  const batch = db.batch();

  // 1. Update contribution status
  batch.update(contributionDoc.ref, {
    status: "refunded",
    refundedAt: timestamp,
  });

  // 2. Update system accounting (decrement virtual pool)
  const systemAccountingRef = db.doc("system/accounting");
  batch.update(systemAccountingRef, {
    virtualStripePool: admin.firestore.FieldValue.increment(-amountUSD),
    totalContributions: admin.firestore.FieldValue.increment(-amountUSD),
    updatedAt: timestamp,
  });

  // 3. Update user contribution record
  const refundUserPath = "users/" + contribution.userId +
    "/contributions/" + contribution.contributionId;
  const userContributionRef = db.doc(refundUserPath);
  batch.update(userContributionRef, {
    status: "refunded",
  });

  // 4. Update user stats
  const userStatsRef = db.doc(
    `users/${contribution.userId}/accounting/stats`
  );
  const userStatsDoc = await userStatsRef.get();

  if (userStatsDoc.exists) {
    const currentStats = userStatsDoc.data() as UserAccountingStats;
    const newTotalContributions = Math.max(0,
      (currentStats.totalContributions || 0) - amountUSD);
    const newImpact = newTotalContributions -
      (currentStats.totalCosts || 0);

    batch.update(userStatsRef, {
      totalContributions: newTotalContributions,
      contributionCount: admin.firestore.FieldValue.increment(-1),
      impact: newImpact,
    });
  }

  // Commit all changes
  await batch.commit();

  const refundLog = "✅ Refund processed: $" +
    amountUSD.toFixed(2) + " for user " + contribution.userId;
  console.log(refundLog);

  return {
    success: true,
    message: `Refund of $${amountUSD.toFixed(2)} processed`,
  };
}

/**
 * Create a Stripe Checkout Session for user contribution
 * This is called from a Cloud Function endpoint
 * @param {object} params - Session parameters
 * @return {Promise} result
 */
export async function createCheckoutSession(params: {
  amount: number; // USD cents
  userId: string;
  successUrl?: string;
  cancelUrl?: string;
}): Promise<{sessionId: string; url: string}> {
  const {amount, userId, successUrl, cancelUrl} = params;

  // Default URLs
  const defaultSuccessUrl =
    "https://ionoff.com/contribute/success";
  const defaultCancelUrl =
    "https://ionoff.com/contribute/cancel";

  try {
    const stripe = getStripeClient();

    // Build success URL with session ID for auto-sign-in after payment
    const baseSuccessUrl = successUrl || defaultSuccessUrl;
    const successSeparator = baseSuccessUrl.includes("?") ? "&" : "?";
    const successUrlWithSession =
      `${baseSuccessUrl}${successSeparator}stripe_session_id={CHECKOUT_SESSION_ID}`;

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: {
              name: "ionoff Community Contribution",
              description: "Support the ionoff community balance",
            },
            unit_amount: amount,
          },
          quantity: 1,
        },
      ],
      mode: "payment",
      success_url: successUrlWithSession,
      cancel_url: cancelUrl || defaultCancelUrl,
      client_reference_id: userId,
      metadata: {
        userId,
      },
    });

    const sessionMsg = `Created checkout session for user ${userId}`;
    console.log(`${sessionMsg}: ${session.id}`);

    // Return the checkout URL as-is - don't modify it!
    return {
      sessionId: session.id,
      url: session.url || "",
    };
  } catch (error: any) {
    console.error("Error creating checkout session:", error);
    throw new Error(`Failed to create checkout session: ${error.message}`);
  }
}

/**
 * Complete payment sign-in - creates a Firebase custom token after Stripe payment
 * This allows auto-sign-in after successful payment without needing magic link
 * @param {string} sessionId - Stripe checkout session ID
 * @return {Promise} result with custom token
 */
export async function completePaymentSignIn(sessionId: string): Promise<{
  success: boolean;
  customToken?: string;
  email?: string;
  uid?: string;
  message?: string;
}> {
  try {
    const stripe = getStripeClient();

    // Retrieve the session from Stripe
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    // Verify payment was successful
    if (session.payment_status !== "paid") {
      return {
        success: false,
        message: "Payment not completed",
      };
    }

    // Get the customer email
    const email = session.customer_email || session.customer_details?.email;
    if (!email) {
      return {
        success: false,
        message: "No email found in payment session",
      };
    }

    // Get or create Firebase user for this email
    let uid: string;
    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      uid = existingUser.uid;
      console.log(`Found existing user for ${email}: ${uid}`);
    } catch (error: any) {
      if (error.code === "auth/user-not-found") {
        const newUser = await admin.auth().createUser({
          email,
          emailVerified: true,
        });
        uid = newUser.uid;
        console.log(`Created new user for ${email}: ${uid}`);
      } else {
        throw error;
      }
    }

    // Create a custom token for this user
    const customToken = await admin.auth().createCustomToken(uid);

    console.log(`Created custom token for ${email} (${uid}) from session ${sessionId}`);
    return {
      success: true,
      customToken,
      email,
      uid,
    };
  } catch (error: any) {
    console.error("Error completing payment sign-in:", error);
    return {
      success: false,
      message: `Failed to complete sign-in: ${error.message}`,
    };
  }
}
