import * as logger from "firebase-functions/logger";

/**
 * Fetch orchestration prompt template from Firestore
 * (v3 - consistent hierarchical structure with A/B testing support)
 *
 * Structure: orchestrationPrompts/{type}/versions/{version-id}
 *
 * @param {any} db - Firestore database instance
 * @param {string} promptType - Prompt type identifier
 * @param {boolean} fetchAll - If true, fetch all active versions for A/B test
 * @return {Promise<string | string[]>} Prompt template(s)
 */
export async function fetchOrchestrationPrompt(
  db: any,
  promptType: "grading" | "synthesis" | "title-generation" |
    "extract-grades" | "model-matching" | "rubric-generation",
  fetchAll = false
): Promise<string |
  Array<{template: string; version: string; variant?: string}>> {
  const versionsRef = db.collection("system")
    .doc("orchestrationPrompts")
    .collection(promptType)
    .doc("versions")
    .collection("versions");

  // Query for active versions
  const querySnapshot = await versionsRef
    .where("active", "==", true)
    .get();

  if (querySnapshot.empty) {
    const errorMsg = `No active ${promptType} prompts found`;
    logger.error(errorMsg, {promptType});
    throw new Error(errorMsg);
  }

  const activeVersions: Array<{
    template: string;
    version: string;
    variant?: string;
    ionoffEquals?: boolean;
  }> = [];

  querySnapshot.forEach((doc: any) => {
    const data = doc.data();
    const template = data?.template;

    if (!template || typeof template !== "string") {
      logger.warn(`Invalid template in ${promptType}/${doc.id}`, {data});
      return;
    }

    // Strip title headers from template
    const strippedTemplate = template
      // eslint-disable-next-line max-len
      .replace(/^#[A-Z-]+#\s*\n*/m, "")
      .trim();

    activeVersions.push({
      template: strippedTemplate,
      version: doc.id,
      variant: data?.variant,
      ionoffEquals: data?.ionoffEquals,
    });
  });

  if (activeVersions.length === 0) {
    throw new Error(`No valid ${promptType} prompts found`);
  }

  logger.info(`✅ Fetched ${promptType} prompt(s)`, {
    count: activeVersions.length,
    versions: activeVersions.map((v) => v.version),
    variants: activeVersions.map((v) => v.variant).filter(Boolean),
  });

  // Return all if requested (for A/B testing OR single variant)
  if (fetchAll) {
    return activeVersions;
  }

  // Return first (and typically only) active version as string
  return activeVersions[0].template;
}

/**
 * Legacy support: fetch specific synthesis variant by name
 * @param {any} db - Firestore database instance
 * @param {string} variant - Variant name (new-plain, a-final, new)
 * @return {Promise<string>} Prompt template
 */
export async function fetchSynthesisVariant(
  db: any,
  variant: "new-plain" | "a-final" | "new"
): Promise<string> {
  const versionsRef = db.collection("system")
    .doc("orchestrationPrompts")
    .collection("synthesis")
    .doc("versions")
    .collection("versions");

  // Find active version with matching variant
  const querySnapshot = await versionsRef
    .where("active", "==", true)
    .where("variant", "==", variant)
    .limit(1)
    .get();

  if (querySnapshot.empty) {
    throw new Error(`No active synthesis variant '${variant}' found`);
  }

  const doc = querySnapshot.docs[0];
  const data = doc.data();
  const template = data?.template;

  if (!template || typeof template !== "string") {
    throw new Error(`Invalid template for synthesis variant '${variant}'`);
  }

  const strippedTemplate = template
    // eslint-disable-next-line max-len
    .replace(/^#[A-Z-]+#\s*\n*/m, "")
    .trim();

  logger.info(`✅ Fetched synthesis variant: ${variant}`, {
    version: doc.id,
  });

  return strippedTemplate;
}

/**
 * Fetch all active synthesis prompts for A/B testing
 * @param {any} db - Firestore database instance
 * @return {Promise<Array>} Array of active synthesis prompts with metadata
 */
export async function fetchAllActiveSynthesisPrompts(
  db: any
): Promise<Array<{
  template: string;
  version: string;
  variant: string;
  ionoffEquals?: boolean;
}>> {
  const result = await fetchOrchestrationPrompt(db, "synthesis", true);

  if (typeof result === "string") {
    throw new Error("Expected multiple synthesis prompts, got single string");
  }

  return result as Array<{
    template: string;
    version: string;
    variant: string;
    ionoffEquals?: boolean;
  }>;
}

/**
 * Fetch orchestration prompt WITH version metadata
 * Always returns version information for tracking purposes
 * @param {any} db - Firestore database instance
 * @param {string} promptType - Prompt type identifier
 * @return {Promise<object>} Prompt template with version metadata
 */
export async function fetchOrchestrationPromptWithVersion(
  db: any,
  promptType: "grading" | "synthesis" | "title-generation" |
    "extract-grades" | "model-matching" | "rubric-generation"
): Promise<{template: string; version: string; variant?: string}> {
  const versionsRef = db.collection("system")
    .doc("orchestrationPrompts")
    .collection(promptType)
    .doc("versions")
    .collection("versions");

  // Query for active versions
  const querySnapshot = await versionsRef
    .where("active", "==", true)
    .limit(1)
    .get();

  if (querySnapshot.empty) {
    const errorMsg = `No active ${promptType} prompts found`;
    logger.error(errorMsg, {promptType});
    throw new Error(errorMsg);
  }

  const doc = querySnapshot.docs[0];
  const data = doc.data();
  const template = data?.template;

  if (!template || typeof template !== "string") {
    throw new Error(`Invalid template in ${promptType}/${doc.id}`);
  }

  // Strip title headers from template
  const strippedTemplate = template
    // eslint-disable-next-line max-len
    .replace(/^#[A-Z-]+#\s*\n*/m, "")
    .trim();

  const result = {
    template: strippedTemplate,
    version: doc.id,
    variant: data?.variant,
  };

  logger.info(`✅ Fetched ${promptType} prompt with version`, {
    version: result.version,
    variant: result.variant,
  });

  return result;
}
