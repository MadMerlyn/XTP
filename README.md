# XTP

An open-source FTP client for the original Xbox, for Windows.

[Download the latest version](https://github.com/husky3g/XTP/releases/latest)

![XTP copying a folder from the PC to an Xbox](docs/files.png)

| Save manager | Music manager |
| --- | --- |
| ![Saves on the Xbox and the PC, with their pictures](docs/saves.png) | ![Soundtracks on the Xbox beside a music folder on the PC](docs/music.png) |

- **Finds consoles for you.** Scans your local networks at startup and recognises an Xbox by its FTP greeting or network adapter. It only reads the greeting and never tries a password.
- **Updates itself.** XTP looks for a new release on GitHub when it starts and offers to install it. The download is checked against the release before it replaces `XTP.exe`. You can turn the check off in the update window.
- **Two-pane file manager.** Drag and drop between PC and Xbox, or straight from Explorer, WinRAR or 7-Zip, with a transfer queue, retry, size checks and a full log.
- **Sends your own game dumps.** Pick an `.iso`, an `.xiso` or an extracted folder. Files are streamed straight out of the disc image, so nothing is unpacked on the PC. XTP looks for games folders on every drive of the connected console and lets you choose where each game goes.
- **Save manager.** Shows the saves in `E:\UDATA` with their own names and pictures, beside a saves folder on the PC (`Documents\XTP Saves`). Drag saves either way, or drop in save folders and zips. Changes made by other programs are picked up automatically: at once on the PC, within about 15 seconds on the Xbox.
- **Music manager.** Shows the dashboard's soundtracks beside a music folder on the PC (`Documents\XTP Music`, or one you choose). Drag songs or album folders across to add them. MP3, M4A, AAC, FLAC, WAV and WMA files are converted to the format the Xbox plays, using the codecs in Windows. Soundtracks and songs can be renamed, deleted and copied back to the PC. The Xbox only holds compressed copies, so XTP tells you when the PC already has a song in the same or better quality, and skips it unless you say otherwise. It never replaces your own files.
- **Automatic music.** Choose a music folder and tick "Send new music to this Xbox automatically". XTP searches its subfolders, sorts songs into albums by their tags (or folder names without tags), then converts, names and sends them. Music added later follows whenever XTP is connected to that Xbox. It never deletes anything from the Xbox.
- **Homebrew store built in.** Browse the [Xbox Homebrew Store](https://github.com/Team-Resurgent/XboxHomebrewStoreApp) catalogue and install to the console in one step.
- **Knows the Xbox drive format.** Names are fitted to FATX rules (42 characters, restricted symbols) and files of 4 GB or more are refused up front.

## Run from source

Needs Node.js 22 or later.

    npm install
    npm start

Other commands: `npm test` (engine tests; set `OFFLINE=1` to skip the live store test), `npm run test:ui` (drives the real window), `npm run dist` (builds `dist/XTP.exe`).

No console to hand? `node test/mock-xbox.js 2121` starts a stand-in, then connect to `127.0.0.1` port `2121` with user and password `xbox`.

To release a version: set it with `npm version 1.2.3 --no-git-tag-version`, describe it in `docs/releases/v1.2.3.md`, commit, then push the tag `v1.2.3`. GitHub builds, tests and publishes `XTP.exe`.

## On the Xbox

Use a dashboard with FTP turned on. The usual login is `xbox` / `xbox`. Original Xbox FTP is not encrypted, so use it on your home network only. Saved passwords are encrypted with your Windows account.

Some games lock saves to one console. XTP can back those up and restore them to the same Xbox, but they may not load on another.

Soundtracks live in `E:\TDATA\fffe0000\music`. Before XTP changes the console's soundtrack list (`ST.DB`), it keeps the previous one on your PC in `%APPDATA%\xtp\soundtrack-backups`. The Xbox allows 100 soundtracks, 500 songs in each and names of 31 characters. Close other soundtrack editors while you use this one.

## Credits and licence

GPL-3.0-or-later, see `LICENSE`. XTP follows the workflow of [FileZilla](https://filezilla-project.org/), but is a separate program and contains no FileZilla code. The soundtrack format is documented by the [Xbox Dev Wiki](https://xboxdevwiki.net/Soundtracks). The store service and its catalogue belong to Team Resurgent and the homebrew authors. XTP is not affiliated with Microsoft, FileZilla or Team Resurgent.
