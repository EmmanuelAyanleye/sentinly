# Planted problems: job board demo

Three problems in [`firestore.rules`](firestore.rules), on purpose. Only J1 is red. For J2 and J3 the rules alone can't show any harm, so Sentinly marks them unsure. With `npx sentinly contribute` and an AI key, it runs the function in Docker on a record like that, and then both are red. The rules don't have comments that say where the problems are, because Sentinly reads the comments.

| Id | Rule | What's wrong | Correct behaviour | What Sentinly says |
|---|---|---|---|---|
| J1 | `jobs`: `allow update` | `suspended` has to stay the same or be missing, so the owner of a suspended job can delete it | It may not be touched at all | Red: a user can delete suspended from their own job |
| J2 | `questions`: `allow create` | It never says which fields may be sent. The function copies all of them, so a question can carry an answer in somebody else's name | Only the fields the app sends | Unsure: the rule accepts fields nobody named |
| J3 | `questions`: `allow create` | A question without `jobId` or `text` is accepted. The function fails on it, and publishes nobody's questions after that | Both have to be there | Unsure: the rule accepts it without jobId and text |

[`demos/firebase-jobs-safe`](../firebase-jobs-safe) is the same job board with rules that have none of these.
