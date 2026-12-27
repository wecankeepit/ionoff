/** What the shared wikiware files (functions/wikiware/, ionoff/src/wikiware/) need to know about this site. */
const ADDRESS = "https://your-site.example";

module.exports = {
  site: {
    address: ADDRESS,
    label: "your-site.example", // as OpenRouter shows it to a visitor who signs in there
    origins: [ADDRESS, "https://your-firebase-project-id.web.app"],
    back: "/",
  },

  /* Marks that go into hashes and seals. Changing one signs visitors out or starts their day's count again. */
  marks: {ip: "ionoff", work: "ionoff", seal: "ionoff"},
  secrets: ["OPENROUTER_SEAL"],

  /* For free AI only: what runs on a visitor's own account or balance is theirs to limit. A turn asks a model up to three times, and
     the gateway counts each ask against its own daily number for this site. */
  limits: {address: 20, all: 100},

  /* A gateway to free models. This copy has none: a change runs on the visitor's own account or balance. */
  gateway: null,

  /* A visitor's own GitHub Copilot plan needs an OAuth app registered for your site, its secret in COPILOT_CLIENT_SECRET, and
     @microsoft/copilot-sdk in package.json. Until then it is not offered (the same empty id is in ionoff/src/wikiware/ionoffAccount.ts). */
  copilot: {clientId: ""},
};
