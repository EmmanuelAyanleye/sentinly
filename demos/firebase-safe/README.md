# Demo app: shop with safe rules (Firebase)

The same shop as [`demos/firebase`](../firebase), with rules that let nobody touch what isn't theirs, and that say which fields a record has to have. Sentinly must find nothing risky here. It's in Sentinly's own tests to catch false alarms.

What's public is public on purpose: the products, the reviews, the shop's settings and the contact form.

Needs Java 21 or newer and the Firebase CLI (`npm install -g firebase-tools`).

```bash
cd demos/firebase-safe
npx sentinly
```
