# Security

If you find a security problem in Sentinly, please report it privately and don't open a public issue. A public issue tells everyone about the problem before there's a fix.

## How to report it

1. Go to [Report a vulnerability](https://github.com/EmmanuelAyanleye/sentinly/security/advisories/new). You need a GitHub account.
2. Fill in the form and submit it. Only you and the maintainer can see it.

You'll get a first reply within 3 days. That's a reply, not a fix. How long a fix takes depends on the problem.

## What to include

- The Sentinly version (`npx sentinly --version`), your Node.js version and your operating system.
- What you did, step by step. A small project that shows the problem helps a lot.
- What happened, and what you expected.
- What somebody could do with it.

Leave out real passwords, keys and customer data. If a report or lock file shows the problem, check it for private things before you attach it.

## Which versions get fixes

Only the latest version on npm for now. Check that the problem is still there in `npx sentinly@latest` before you report it.

## What counts

Anything that breaks what the README says under [Safe by design](README.md#safe-by-design). For example:

- Sentinly changes your own files or database when it said it would only use a copy.
- The copy connects to something outside itself.
- A password, token or key ends up in the lock file, the report or the output.
- Sentinly sends requests to an address that isn't your own machine, other than the ones the README names.
- `contribute` lets the other project's code reach your files, your keys or the internet while it's being tested.
- An AI is sent a `.env` file, a file of keys or something Git ignores, or anything at all before you said yes. Passwords and keys inside the code are taken out where Sentinly recognizes them. One it missed is worth telling us about too.

If Sentinly missed a hole in your app, or flagged something that's fine, that's a normal bug. Open an [issue](https://github.com/EmmanuelAyanleye/sentinly/issues) for it, without details that would help someone attack your app.
