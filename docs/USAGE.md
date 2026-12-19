# Usage guide

The two optional extras: running your own script on every new clip, and sending the results to a Google Sheet.

## Hooking up the face-counting script

During setup, the last question asks for a command to run on each new clip. Enter the command, and the clip's full path is added at the end. For example:

```
python3 /Users/temple/face-counter/count_faces.py
```

…runs `python3 /Users/temple/face-counter/count_faces.py "/Users/temple/Camera Clips/2026-12-18/Kitchen_2026-12-18_09-15-02.mp4"` for every new clip. You can also skip this and point the script at the **Camera Clips** folder instead.

### What the script should print

The downloader reads the **last line** the script prints for each clip:

- **A number**, such as `7`, goes in the **Faces** column.
- **A JSON object**, such as `{"faces": 7, "staff": 2}`, puts `faces` (or `face_count`/`count`) in the Faces column. The other fields go in the Details column.
- **Anything else** is kept as text in the Details column.

Every clip gets one row in **`Camera Clips/results.csv`** (it opens in Excel or Numbers), even when no script is set up.

## Google Sheet (optional)

The same rows can also go to a Google Sheet, which then fills in by itself. The Sheet gets a **Clips** tab with one row per clip and a **Daily totals** tab with clips and faces per day. Setting it up takes about 5 minutes on any computer:

1. Create a new Google Sheet in the Google account that should own the data, for example "Kitchen face counts".
2. In the Sheet, open **Extensions → Apps Script**. Delete what's there and paste in everything from [`google-sheet/Code.gs`](google-sheet/Code.gs).
3. In the pasted code, change `change-this-password` on the `TOKEN` line to a password of your own. Click **Save**.
4. Click **Deploy → New deployment**, click the gear icon, and choose **Web app**. Set **Execute as: Me** and **Who has access: Anyone**, then click **Deploy**. Approve the permissions Google asks for. Google may show an "unverified app" warning because you wrote the script yourself. Click **Advanced → Go to (project name)**.
5. Copy the **Web app URL**, which ends in `/exec`.
6. On the Mac mini, run **Set up.command** again. Press Enter through the earlier questions to keep the answers, then paste the URL and type the password when asked. Setup sends a test row ("(setup test)"), so you can see that it worked.

Notes:
- "Anyone" means anyone who has the long, secret URL **and** the password can add rows. Nobody can read the Sheet through it. The Sheet itself stays private to its owner.
- If the internet is down, rows wait in `data/sheet-queue.jsonl` and are sent on the next run. To send them right away, run `bash ~/EufyClipDownloader/run.sh --send-results`.
- Each clip is written once. Sending the same clip again doesn't create a duplicate row.
- If you edit the Apps Script later, use **Deploy → Manage deployments → Edit → Version: New version**, so the URL stays the same.
