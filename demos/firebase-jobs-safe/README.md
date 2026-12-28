# Demo app: job board with safe rules (Firebase)

The same job board as [`demos/firebase-jobs`](../firebase-jobs), with rules that say which fields a record has to have, and which may change. Sentinly must find nothing here, not even something to look at. It's in Sentinly's own tests to catch false alarms.

Jobs and published questions are public on purpose.

Needs Java 21 or newer and the Firebase CLI (`npm install -g firebase-tools`).

```bash
cd demos/firebase-jobs-safe
npx sentinly
```
