# Demo app: shop (Firebase)

> **Do not deploy these rules.** They are deliberately insecure. They exist so Sentinly has real holes to find and so Sentinly's own tests can check it finds them.

A small shop without a server: the browser talks to Firestore, and [`firestore.rules`](firestore.rules) decides who may do what. It has 7 planted holes and 3 traps, listed in [HOLES.md](HOLES.md). [`src/shop.js`](src/shop.js) is the code that uses the database. There is no Firebase project behind it, and none is needed.

## Try Sentinly on it

Needs Java 21 or newer and the Firebase CLI (`npm install -g firebase-tools`).

```bash
cd demos/firebase
npx sentinly
```

It runs the rules in Firebase's local emulator, on an empty database, and writes a report.
