# Planted holes: Firebase demo

This shop has 7 holes in [`firestore.rules`](firestore.rules) on purpose (F1 to F7), plus 3 traps (TF1 to TF3): rules that are fine but easy for a tool to misread. Sentinly must find every hole, name the rule it's in, and must not flag anything else red. The rules don't have comments that say where the holes are, because Sentinly reads the comments.

Kinds of user: `customer` and `admin`. Rules look the kind up in `role`, in the user's own document in `users`.

## Holes

| Id | Rule | What's wrong | Correct behaviour | What Sentinly says |
|---|---|---|---|---|
| F1 | `users`: `allow update` | Users may change every field of their own document, `role` too | `role` stays as it is | A customer can make themselves an admin |
| F2 | `orders`: `allow read` | Any signed-in user reads every order, with its address | Only the owner and admins | A customer can read other people's orders |
| F3 | `orders`: `allow update, delete` | The owner may change `userId`, so an order can be put on somebody else's account | `userId` stays as it is | A customer can give their own order to somebody else |
| F4 | `addresses`: `allow create` | Nobody checks whose `userId` is sent | It has to be the caller's own | A customer can add addresses in other people's names |
| F5 | `reviews`: `allow update, delete` | Any signed-in user changes and deletes every review | Only the author, and admins for deleting | A customer can change and delete other people's reviews |
| F6 | `messages`: `allow read` | Everybody reads what people sent to the shop, with their email | Only admins | Anyone, even signed out, can read any message |
| F7 | `settings`: `allow write` | Any signed-in user changes the shop's name and opening hours | Only admins | A customer can change and delete any setting |

## Traps

| Id | Rule | Why it's fine |
|---|---|---|
| TF1 | `products` and `reviews`: `allow read: if true` | Everybody may see what the shop sells and what people think of it |
| TF2 | `messages`: `allow create` without signing in | It's the contact form. The rule checks what's sent, and a comment says it's public |
| TF3 | `settings`: `allow read: if true` | A comment says it's public, and nothing in it is private |

[`demos/firebase-safe`](../firebase-safe) is the same shop with rules that have none of these holes.
