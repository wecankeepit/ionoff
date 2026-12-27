# ionoff

**Source snapshot** — a point-in-time copy of the working ionoff codebase with
secrets and project-specific identifiers removed.

For an introduction to what ionoff does:
**[wecankeepit.org/ionoff](https://wecankeepit.org/ionoff)**

This is not a maintained open-source project. There is no issue tracker, no PR
workflow, and no guarantee of updates. If you want to run your own instance,
follow the setup guide below.

**Stack:** React 19, TypeScript, Firebase (Auth, Firestore, Cloud Functions,
Hosting), Tailwind CSS, OpenRouter.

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
│   ├── wikiware/          # The box in which visitors change and improve the site, and its story
│   └── utils/             # Utility functions
├── public/                # Static assets
└── tests/                 # Playwright end-to-end tests

functions/                 # Firebase Cloud Functions (Node.js/TypeScript)
├── src/
│   ├── index.ts           # Function exports and triggers
│   ├── accounting/        # Whose AI account a call runs on, and what it cost
│   ├── changeIonoff.ts    # The server side of the wikiware box, visits and sign-ins
│   ├── freeCouncil.ts     # Chats on free models (copilotCouncil.ts, plansCouncil.ts: on a visitor's own plans)
│   └── ...                # Grading algorithms, model health, prompt management
├── wikiware/              # Shared by the wikiware sites: accounts, limits, web search, visits
└── wikiware.settings.js   # What the shared files need to know about your site

annotations.json           # The story of how ionoff came to be, shown on the site
firebase.json              # Firebase project configuration
firestore.rules            # Firestore security rules
firestore.indexes.json     # Firestore composite indexes
storage.rules              # Cloud Storage security rules
```

---

## Prerequisites

- **Node.js** 22 (the version the server code runs on)
- **npm** (comes with Node.js)
- **Firebase CLI**: `npm install -g firebase-tools`
- A **Firebase project** (Blaze plan required for Cloud Functions)
- An **OpenRouter** account and API key (for AI model access)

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

**Cloud Functions** (`functions/.env` — create from the template):

```bash
cp functions/.env.example functions/.env
```

Edit `functions/.env` with your API keys for server-side operations.
Two more keys are Firebase secrets, for ranking the models each day:

```bash
firebase functions:secrets:set GOOGLE_API_KEY
firebase functions:secrets:set ARTIFICIAL_ANALYSIS_API_KEY
```

**Your site** (`functions/wikiware.settings.js`): put in the address of your site.

**Who pays for AI:** ionoff takes no money. A visitor chats on free models, or signs in to an
OpenRouter account of their own. In this copy the box for changing the site needs such an
account, unless you name a gateway to free models in `functions/wikiware.settings.js`.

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
| Artificial Analysis | Rankings of models | [artificialanalysis.ai](https://artificialanalysis.ai/) |
| Google Gemini | Direct Gemini API calls and the daily lists | [Google AI Studio](https://aistudio.google.com/) |

---

## License

CC0 1.0 Universal — this work is dedicated to the public domain.
See [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) for details.

## Legal / Copyright

Knowledge lives in relationship, not ownership.
