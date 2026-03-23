# ionoff

**Source snapshot** — a point-in-time copy of the working ionoff codebase with
secrets and project-specific identifiers removed.

For an introduction to what ionoff does:
**[wecankeepit.org/ionoff](https://wecankeepit.org/ionoff)**

This is not a maintained open-source project. There is no issue tracker, no PR
workflow, and no guarantee of updates. If you want to run your own instance,
follow the setup guide below.

**Stack:** React 19, TypeScript, Firebase (Auth, Firestore, Cloud Functions,
Hosting), Tailwind CSS, OpenRouter, Stripe.

---

## Architecture

```
ionoff/                    # React 19 frontend (Create React App)
├── src/
│   ├── components/        # UI components (chat, sidebar, grading matrix, etc.)
│   ├── hooks/             # Custom React hooks
│   ├── services/          # Business logic and API integration
│   ├── firebase/          # Firebase client configuration
│   ├── types/             # TypeScript type definitions
│   └── utils/             # Utility functions
├── public/                # Static assets
└── tests/                 # Playwright end-to-end tests

functions/                 # Firebase Cloud Functions (Node.js/TypeScript)
├── src/
│   ├── index.ts           # Function exports and triggers
│   ├── accounting/        # Stripe payments and cost tracking
│   ├── coaching/          # AI coaching features
│   └── ...                # Grading algorithms, model health, prompt management

firebase.json              # Firebase project configuration
firestore.rules            # Firestore security rules
firestore.indexes.json     # Firestore composite indexes
storage.rules              # Cloud Storage security rules
```

---

## Prerequisites

- **Node.js** ≥ 16 (recommend 18+)
- **npm** (comes with Node.js)
- **Firebase CLI**: `npm install -g firebase-tools`
- A **Firebase project** (Blaze plan required for Cloud Functions)
- An **OpenRouter** account and API key (for AI model access)
- A **Stripe** account (for payment processing — optional if you remove payment features)

---

## Setup Guide

### 1. Create a Firebase Project

1. Go to [Firebase Console](https://console.firebase.google.com/)
2. Create a new project
3. Enable these services:
   - **Authentication** (Email/Password provider at minimum)
   - **Cloud Firestore** (start in production mode)
   - **Cloud Functions** (requires Blaze billing plan)
   - **Hosting**
   - **Cloud Storage** (if needed)
4. Register a **Web App** in Project Settings to get your Firebase config values

### 2. Configure Environment Variables

**Frontend** (`ionoff/.env.local` — create from the template):

```bash
cp ionoff/.env.example ionoff/.env.local
```

Edit `ionoff/.env.local` with your Firebase project values and API keys:
- `REACT_APP_FIREBASE_API_KEY` — from Firebase Console → Project Settings
- `REACT_APP_FIREBASE_AUTH_DOMAIN` — `your-project-id.firebaseapp.com`
- `REACT_APP_FIREBASE_PROJECT_ID` — your Firebase project ID
- `REACT_APP_FIREBASE_STORAGE_BUCKET` — `your-project-id.firebasestorage.app`
- `REACT_APP_FIREBASE_MESSAGING_SENDER_ID` — from Firebase Console
- `REACT_APP_FIREBASE_APP_ID` — from Firebase Console
- `REACT_APP_OPENROUTER_API_KEY` — from [OpenRouter](https://openrouter.ai/)
- `REACT_APP_STRIPE_PUBLISHABLE_KEY` — from [Stripe Dashboard](https://dashboard.stripe.com/)

**Cloud Functions** (`functions/.env` — create from the template):

```bash
cp functions/.env.example functions/.env
```

Edit `functions/.env` with your API keys for server-side operations.

### 3. Update Project References

Search for `your-firebase-project-id` in the codebase and replace with your actual Firebase project ID. Key locations:
- `.firebaserc`
- `ionoff/src/services/gradePersistence.ts` (Cloud Function URL)
- Any test files referencing Cloud Function endpoints

### 4. Install Dependencies

```bash
# Frontend
cd ionoff
npm install

# Cloud Functions
cd ../functions
npm install
```

### 5. Deploy Firebase Rules and Indexes

```bash
firebase login
firebase use --add    # Select your project

# Deploy Firestore rules and indexes
firebase deploy --only firestore:rules,firestore:indexes

# Deploy Storage rules
firebase deploy --only storage
```

### 6. Deploy Cloud Functions

```bash
firebase deploy --only functions
```

### 7. Run Locally

```bash
cd ionoff
npm start
```

The app will be available at `http://localhost:3000`.

### 8. Build and Deploy to Firebase Hosting

```bash
cd ionoff
npm run build
cd ..
firebase deploy --only hosting
```

---

## API Keys You'll Need

| Service | Purpose | Where to Get |
|---------|---------|-------------|
| Firebase | Backend infrastructure | [Firebase Console](https://console.firebase.google.com/) |
| OpenRouter | AI model access (GPT-4o, Claude, Gemini, etc.) | [openrouter.ai](https://openrouter.ai/) |
| Stripe | Payment processing | [stripe.com](https://stripe.com/) |
| Google Gemini | Direct Gemini API calls (optional) | [Google AI Studio](https://aistudio.google.com/) |
| OpenAI | Direct OpenAI API calls (optional) | [platform.openai.com](https://platform.openai.com/) |

---

## License

CC0 1.0 Universal — this work is dedicated to the public domain.
See [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) for details.

## Legal / Copyright

Knowledge lives in relationship, not ownership.

---

*This snapshot was generated on 2026-03-22.*
