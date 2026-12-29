# Demo app: job board (Firebase)

> **Do not deploy these rules.** They are deliberately insecure. They exist so Sentinly has real holes to find and so Sentinly's own tests can check it finds them.

A small job board. People post jobs and ask questions about them, and [`functions/index.js`](functions/index.js) publishes the questions. The planted problems are about what's in a record, not whose it is. They're listed in [HOLES.md](HOLES.md). There is no Firebase project behind it, and none is needed.

Needs Java 21 or newer and the Firebase CLI (`npm install -g firebase-tools`).

```bash
cd demos/firebase-jobs
npx sentinly
```

Sentinly tests the rules. It doesn't run the function, except with `npx sentinly contribute`, Docker and an AI key: then it can show what J2 and J3 do to other people.
