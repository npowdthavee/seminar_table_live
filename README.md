# Seminar Table

Students join with a class code and a name, then tap in and out as they speak. The page, the server and the database all run on Cloudflare. No student accounts are needed.

## Put it online

1. In the Cloudflare dashboard, go to Workers & Pages, select Create application, then GitHub, and choose this repository.
2. Name the Worker `seminar-table`. It must match `name` in `wrangler.jsonc`, or the build fails. Leave the build command empty and the deploy command as `npx wrangler deploy`.
3. Select Save and Deploy.
4. Open the Worker's Settings. Under Variables and Secrets, add a Secret called `HOST_PASSWORD`, then select Deploy. Until you do this, anyone with the address can open a room.

Never put the password in this repository. After setup, each change saved to the connected branch goes live automatically.

## Good points

The instructor's screen has a Good point button for the person speaking and the one who spoke before. Each turn can be marked once, and tapping again removes the mark. The totals appear only in the results you copy or download.

## Student data

Names, talk times and good points are stored in the room's own database on Cloudflare. Each room deletes itself seven days after it is opened. Change `KEEP_DAYS` at the top of `src/index.js` for a different period. Download the CSV before then.

## Files

- `src/index.js` is the whole app
- `wrangler.jsonc` tells Cloudflare how to run it
