# 📚 SelfStudys PDF Downloader

A browser userscript that gets past the Adobe Embed and Flipbook viewers on selfstudys.com, saves the real PDF with its proper name, and adds an animated download dock to the page.

**Version 2.0 adds batch downloads:** tick as many papers as you want, then save them as one ZIP or as separate files, in **HD** (the original file) or **Normal** (a smaller compressed copy).

The project page lives in `index.html` (it works as a GitHub Pages site).

## ✨ Features

- **One-click download** of the paper you're viewing, named after its real title.
- **Select multiple**: adds a checkbox next to every paper link on a listing page, plus a panel with the same list, a filter box and select-all.
- **ZIP or Files**: get everything in one archive named after the page, or each PDF on its own.
- **HD or Normal**:
  - *HD* saves the original file, untouched.
  - *Normal* redraws each page at about 100 DPI as a JPEG, so scanned papers often shrink several times over (a 3-page, 9.8 MB scan came out at 0.8 MB in testing). Text in a Normal copy can't be selected. If the copy would be larger than the original, the original is kept.
- Per-file progress, cancel at any time, and failed files stay ticked so you can retry them.
- Your Quality and Save-as choices are remembered.
- Everything runs in your browser. The ZIP and Normal copies are made on your device.

## 🛠️ How to install

### Step 1: Install Tampermonkey
* 🌐 **[Chrome / Brave](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo)**
* 🟦 **[Microsoft Edge](https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd)**
* 🦊 **[Firefox (desktop and Android)](https://addons.mozilla.org/firefox/addon/tampermonkey/)**
* 🍎 **[Safari](https://apps.apple.com/app/tampermonkey/id1482490089)**

> On Chrome and Edge, open Tampermonkey's extension details page and turn on **Allow user scripts**, or the script won't run.

### Step 2: Install the script
1. **[👉 Click here to install the script 👈](https://raw.githubusercontent.com/sam15x7/selfstudys-downloader/main/selfstudys-downloader.user.js)**
2. Tampermonkey opens a tab showing the script. Press **Install**.

Updates are picked up automatically.

### Step 3: Download your papers
- **One paper:** open it on [selfstudys.com](https://www.selfstudys.com/) and press the animated **Download** button in the bottom-right corner.
- **Many papers:** open a page that lists papers or chapters and press **Select multiple**. Tick papers using the checkboxes next to the links or in the panel, choose **HD / Normal** and **ZIP / Files**, then press **Download**.

> If you choose **Files**, your browser may ask whether the site can download several files. Allow it, or use **ZIP** instead.

## ⚠️ Note
For personal study only. Please don't re-upload or sell downloaded material. Not affiliated with selfstudys.com.
