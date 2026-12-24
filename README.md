# Seminar Table

Students join with a class code and a name, then tap in and out as they speak. The page, the server and the database all run on Cloudflare. No student accounts are needed.

## Put it online

1. In the Cloudflare dashboard, go to Workers & Pages, select Create application, then GitHub, and choose this repository.
2. Name the Worker `seminar-table`. It must match `name` in `wrangler.jsonc`, or the build fails. Leave the build command empty and the deploy command as `npx wrangler deploy`.
3. Select Save and Deploy.
4. Open the Worker's Settings. Under Variables and Secrets, add a Secret called `HOST_PASSWORD`, then select Deploy. Until you do this, anyone with the address can open a room.

Never put the password in this repository. After setup, each change saved to the connected branch goes live automatically.

## Prepare questions

The Prepare questions button on the start page, or `/prepare`, asks for `HOST_PASSWORD`. Save a title and its questions there before class, one question on each line. Open the room from the same page when class starts, and the questions appear beside the table. Tap a question to highlight it. Prepared seminars stay until you delete them, so one can be opened for several classes, and editing one doesn't change rooms already open. Students' phones don't show the questions.

## Good points

The instructor's screen has a Good point button for the person speaking and the one who spoke before. Each turn can be marked once, and tapping again removes the mark. The totals appear only in the results you copy or download.

## Past classes

Every room is saved as it happens, with nothing to press. The Past classes button on the start page, or `/past`, asks for `HOST_PASSWORD` and lists each class with its date. From there you can download its CSV, open it or delete it. The list stays shut if no `HOST_PASSWORD` is set.

## Student data

Names, talk times and good points are stored in the room's own database on Cloudflare. Each room deletes itself a year after it is opened. For a different period, change `KEEP_DAYS` at the top of `src/index.js` and the places in that file that tell people "a year". Rooms opened while the period was seven days still delete themselves after seven days.

## Files

- `src/index.js` is the whole app
- `wrangler.jsonc` tells Cloudflare how to run it
