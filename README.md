# Eufy clip downloader

## Download

1. Go to the [latest release](https://github.com/krishbhandari/eufy-clip-downloader/releases/latest) and download `eufy-clip-downloader.zip`.
2. Double-click the ZIP to unzip it.
3. Open the unzipped folder and double-click `Set up.command`, then answer the questions in the window. The full walkthrough is under "Install on the Mac mini" below.

Automatically saves event clips from the temple's Eufy cameras (one, several or all of them) from the Eufy HomeBase 3 as MP4 files on this computer, every hour. Nobody has to open the Eufy app and download clips one by one any more.

- Clips are saved in a **Camera Clips** folder in your home folder, one sub-folder per day (for example `Camera Clips/2026-12-18/Tea-counter_2026-12-18_13-40-41.mp4`).
- Clips that were already saved are skipped, so nothing is downloaded twice.
- It talks to the HomeBase over the local network, so the computer must be on the same network as the HomeBase.
- It can run a command on every new clip, such as the face-counting script. Results go to `results.csv` and, optionally, to a Google Sheet.

---

## Before you start (5 minutes, on a phone)

1. **Make a separate Eufy account for the downloader**, for example `rmd-kitchen-clips@gmail.com`. Using its own account means it never signs anyone out of the Eufy app.
2. In the Eufy app on the **main** temple account, share the HomeBase and the cameras with that new account, and give it **Admin** rights. The HomeBase only hands out its event list to an Admin.
3. Accept the invite in the Eufy app on the new account, then sign out of it on the phone.

## Install on the Mac mini

1. Download the ZIP and double-click it to unzip it.
2. Open the unzipped folder and **double-click `Set up.command`**.
   - If macOS says it "cannot be opened because it is from an unidentified developer", click **Done**. Then open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to "Set up.command".
   - Another way that always works: open the **Terminal** app, type `bash ` (with a space after it), drag the file `setup.sh` from the folder into the Terminal window, and press Enter.
3. Follow the questions in the window:
   - Enter the **new** Eufy account's email and password. The password isn't shown as you type.
   - If Eufy emails a verification code or shows a captcha picture, type it in.
   - Pick the cameras from the list by number, such as `1,3`, or press Enter for all of them.
   - Press Enter to accept the default answers for the rest.
4. When it says **All set!**, the first download starts in the background and the **Camera Clips** folder opens.
5. **Keep the Mac awake:** in **System Settings → Energy** (or Energy Saver), turn on **Prevent automatic sleeping when the display is off**.

Setup downloads its own copy of Node.js and ffmpeg into `~/EufyClipDownloader`. Nothing else on the Mac changes, and no administrator password is needed.

## Everyday use

There's nothing to do. Every hour it checks the HomeBase for new clips and saves them.

- **Download right away:** double-click `Download now.command`.
- **See what happened:** open `~/EufyClipDownloader/data/logs/`. There's one log file per day.
- **Stop it:** double-click `Stop hourly downloads.command`. Saved clips are kept.
- **Change the cameras, account or folder:** run `Set up.command` again. It keeps your earlier answers as defaults.
- **Fetch older clips once:** in Terminal, run `bash ~/EufyClipDownloader/run.sh --days 14`. The HomeBase keeps clips for as long as its storage allows.

## Hooking up the face-counting script

During setup, the last question asks for a command to run on each new clip, such as a face-counting script. Results go to `Camera Clips/results.csv` and, optionally, to a Google Sheet. See [docs/USAGE.md](docs/USAGE.md#hooking-up-the-face-counting-script) for what to enter and what the script should print.

## Google Sheet (optional)

The same rows can also go to a Google Sheet, which then fills in by itself, with a **Clips** tab (one row per clip) and a **Daily totals** tab. Setting it up takes about 5 minutes: see [docs/USAGE.md](docs/USAGE.md#google-sheet-optional).

## Moving to a Raspberry Pi later

The same files work on a Raspberry Pi with the 64-bit Raspberry Pi OS. Copy the folder to the Pi and run:

```
bash setup.sh
```

It schedules the hourly run with `cron` instead of the Mac's launchd.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| `Eufy asked for a verification code` in the log | Eufy wants a fresh sign-in. Run `Set up.command` again. |
| `Couldn't reach Eufy's servers` | Check the Mac's internet connection. |
| `Could not download clip … no-data` | The HomeBase no longer has that clip (storage full, or the clip was deleted). |
| `does not offer clip downloads for this camera and HomeBase combination` | Send the log to whoever set this up. The camera or HomeBase model isn't supported by the Eufy library yet. |
| No new clips, no errors | Check that the Mac is awake and on the same network as the HomeBase. |

For a deeper look, run `bash ~/EufyClipDownloader/run.sh --dump-records`. It saves the raw event list the HomeBase returned into `data/records-page*.json`.

## How it works (for developers)

- `download-clips.mjs` uses the community [`@mega-yfue/eufy-sdk`](https://www.npmjs.com/package/@mega-yfue/eufy-sdk), which is unofficial and not affiliated with Anker/Eufy. It signs in, reads the HomeBase's `history_record_info` table over P2P for the date range, downloads each clip with the camera's `downloadRecording` (HomeBase 3 keeps clips unencrypted), and muxes the H.264/H.265 and AAC streams into MP4 with ffmpeg (`ffmpeg-static`).
- Settings, the Eufy session and the list of saved clips live in `data/` (`config.json` is only readable by the Mac's user). **Never commit `data/`.** The `.gitignore` already excludes it.
- Eufy changes its servers from time to time, and that can break the library. Updating means bumping `@mega-yfue/eufy-sdk` in `package.json` and running setup again.
- Requires Node.js 24.5 or newer. `setup.sh` installs it locally if needed.
