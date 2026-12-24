# Seminar Table

Students join with a class code and a name, then tap in and out as they speak. The page, the server and the database all run on Cloudflare. No student accounts are needed.

## Put it online

1. In the Cloudflare dashboard, go to Workers & Pages, select Create application, then GitHub, and choose this repository.
2. Name the Worker `seminar-table`. It must match `name` in `wrangler.jsonc`, or the build fails. Leave the build command empty and the deploy command as `npx wrangler deploy`.
3. Select Save and Deploy.
4. Open the Worker's Settings. Under Variables and Secrets, add a Secret called `HOST_PASSWORD`, then select Deploy. Until you do this, anyone with the address can open a room.

Never put the password in this repository. After setup, each change saved to the connected branch goes live automatically.

## Attendance

Select Attendance on the room screen to open a separate page for the instructor, and add your class list there. New rooms use the same list until you change it. NTU's class attendance `.xls` works as downloaded, and so do `.xlsx`, CSV and pasted names. The page shows who has not joined, asks about typed names it cannot match with confidence, and adds attendance to the CSV. Keep this page off the projector.

The file is read on the instructor's device. Only the names are sent, and only the instructor's link can read them.

## Student data

Never put a real class list in this repository.


Names, the class list and talk times are stored in the room's own database on Cloudflare. Each room deletes itself seven days after it is opened. The class list is also saved on its own, with names only, so later rooms can use it. It stays until you select Change list, then Delete the saved list, and rooms already open keep their copy until they expire. It is saved only when `HOST_PASSWORD` is set, and anyone with that password can see it. Change `KEEP_DAYS` at the top of `src/index.js` for a different period. Download the CSV before then.

## Files

- `src/index.js` is the server and the pages for students and the room screen
- `src/class.html` is the attendance page
- `src/roster.js` matches typed names to the class list. Test it with `node --test`
- `wrangler.jsonc` tells Cloudflare how to run it
