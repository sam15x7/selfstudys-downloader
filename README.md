# 📚 SelfStudys PDF Downloader

A browser userscript that gets past the Adobe Embed and Flipbook viewers on selfstudys.com, saves the real PDF with its proper name, and adds an animated download dock to the page.

**Version 2.0 adds batch downloads:** tick as many papers as you want, then save them as one ZIP or as separate files, in the site's **HD** or **Normal** version.

The project page lives in `index.html` (it works as a GitHub Pages site).

## ✨ Features

- **One-click download** of the paper you're viewing, named after its real title.
- **Select multiple**: adds a checkbox to every paper on a list page, plus a panel with the same list, a filter box and select-all. Lists split over several pages can be added in one click.
- **ZIP or Files**: get everything in one archive named after the page, or each PDF on its own.
- **HD or Normal**: selfstudys.com offers most papers in two versions (the regular PDF button and the HD button). The script fetches the one you pick for every paper, and falls back to the other version if a paper doesn't have it. The single Download button follows this choice too.
- Per-file progress, cancel at any time, and failed files stay ticked so you can retry them.
- Your Quality and Save-as choices are remembered.
- Everything runs in your browser. The ZIP is made on your device.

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
- **Many papers:** open a page that lists papers or chapters and press **Select multiple**. Tick papers using the checkboxes in the list or in the panel (for lists split over several pages, press **Add papers from …** to bring in the rest), choose **HD / Normal** and **ZIP / Files**, then press **Download**.

> If you choose **Files**, your browser may ask whether the site can download several files. Allow it, or use **ZIP** instead.

## ⚠️ Note
For personal study only. Please don't re-upload or sell downloaded material. Not affiliated with selfstudys.com.
