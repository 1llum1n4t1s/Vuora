# 📖 Vuora

> [日本語版](README.md) もあります。

A Chrome / Firefox extension that consolidates **15 features for comfortable browsing** into a single popup.
All features start OFF — opt in only to what you need — and normal processing stays on-device.
The interface follows your browser's UI language (9 languages: English, Japanese, Simplified Chinese, Traditional Chinese, Korean, Spanish, French, German, and Brazilian Portuguese; English otherwise). You can also switch to a different language with the selector next to the popup title.

---

## ✨ Features

| Feature | Description |
|---------|-------------|
| 🧹 **YouTube Enhancements** | Hide Shorts, comments and live chat / subscriptions-as-grid / broadcast-time overlay / hide channels from other countries / hide unsubscribed channels on Home / reduce live latency / quality, speed, and volume selection / reverse playlist playback / game-screen zoom / send to Gemini Notebook / blocked words (hide listed videos whose title or channel name matches) and more — **42 sub-features** |
| 🐦 **X cleaner** | Hide the right pane, trends, who to follow, ads, Premium upsells, Grok, replies to posts and more + open Home on "Following" + show every photo of multi-photo posts on the Media tab + show Media tab photos in their original proportions + save images in original quality (**13 sub-features**) |
| 📦 **Amazon Subscribe & Save total per delivery** | Retrieves prices even when the list has none and shows totals. Totals filled in with current prices or previous delivery unit prices are labelled as reference totals |
| 🏆 **Amazon jump-to-ranking button** | Shows a "Best Sellers Rank" link with the rank and category under the product title, one-click jump to the most specific subcategory |
| 📦 **Amazon seller / shipper badge** | Shows the seller and shipper under the product title. Sold by Amazon / marketplace seller shipped by Amazon / marketplace seller / unconfirmed are distinguished by text and color |
| 🗂️ **Google Photos cleanup** | On Google Photos, find duplicate and similar photos and videos, or delete items by date range. Both move items to the trash after you confirm, and can be undone right afterwards |
| 📷 **Instagram cleaner** | Hide Reels / Explore / Stories / Threads promotion etc. + video seek bar + image download (**12 sub-features**) |
| 🎵 **TikTok cleaner** | Hide comments / suggested accounts + image download (**3 sub-features**) |
| 🔊 **Volume Booster** | Amplify tab audio 0–300%. Distortion guard / night mode / wall-thump guard / mute / 10-band equalizer (with presets) |
| 🎞️ **Video Gamma** | Adjust `<video>` brightness with a slider shown on the video (the value is shared by all tabs) |
| 🖥️ **Remove video black bars** | Removes black bars on ultrawide screens by zooming or stretching |
| 🎮 **Game-screen zoom on videos** | On sites other than YouTube, a "Game screen" button appears when you hover a video and zooms just the area you select (adjustable with handles, kept until reload) |
| ⏩ **Video speed & PiP** | On sites other than YouTube, buttons appear at the top left when you hover a video to change playback speed (0.25–4x) and toggle picture-in-picture |
| 🔄 **Rotate video** | Rotate in 90° steps with buttons shown on the video (restored by reloading or turning it OFF) |
| 🌓 **Image Gamma** | Adjust image brightness with a slider that appears when you rest the pointer on an image (shared by all tabs, separate from the video value) |
| ↪️ **Rotate image** | Rotate in 90° steps with buttons that appear when you rest the pointer on an image (restored by reloading or turning it OFF) |
| 🔍 **Loupe** | Cursor-following circular magnifier, handy for inspecting details of a paused video |
| 📖 **Wikipedia reading settings** | Rebuilds articles into a layout centered on search, contents and the text. Adjust article width, typefaces, text size, line spacing and colors; sticky contents, collapsible article info, image viewer, and link / reference previews. Switching off restores the original page |
| 🎨 **Color Picker** | Pick a color from the screen and copy as HEX / RGB / HSL, with up to 20 history entries |
| 📝 **Memo** | A single note you can jot down in the popup (up to 24,576 bytes). Stored encrypted on this device; with settings sync ON, the ciphertext and its key are synced too, so anyone with access to your Google account can read it. Not included in settings files |

> 📥 **Image download** is a sub-feature of the Instagram / TikTok / X cleaners (not available on YouTube). For X, turn on the master toggle and the image and video download option under "Extras" in the X tab. X videos can be saved when the poster allows downloads.

---

## 💾 Install

- **Chrome / Edge**: search for **"Vuora"** on the [Chrome Web Store](https://chrome.google.com/webstore)
- **Firefox (142 or later)**: search for **"Vuora"** on [addons.mozilla.org](https://addons.mozilla.org/)

**All 15 features are available on Firefox**, except that the Color Picker cannot pick colors from the screen because Firefox does not support the EyeDropper API (entering, adjusting and keeping a history of color codes works). The Volume Booster processes audio inside the page and is not applied on DRM-protected video sites (Netflix, Prime Video, etc.).

---

## 🚀 How to use

1. Click the toolbar icon to open the popup.
2. **Turn ON only the master toggles you need** (everything is OFF by default).
3. Tune the details (the 42 YouTube Enhancements sub-features, the volume slider, etc.) in the popup. Settings are kept.

Switch between the eleven tabs (YouTube / X / Instagram / TikTok / Wikipedia / Amazon / Google Photos / Tune / Color Picker / Memo / Settings) with the icon rail on the left edge (number keys 1–9 and 0 also work, except for Google Photos). The popup reopens on the screen you used last.

On YouTube watch pages, quality, volume, speed, broadcast time and more sit in a row of chips just above the control bar, and the other settings are in the panel opened by the gear button.

**Instagram video controls**: turn on the cleaner and "Show a seek bar on videos" in the "Instagram" tab to change the playback position with a bar. While a video is at least half visible and no input or button has focus, the **Space key** toggles playback (videos held by "Block videos in posts" are excluded until you release them with that video's "Play this video").

**Contact**: send questions, bug reports and requests from the bottom of the popup. The first time, you verify yourself with a six-digit code sent by email.

### Settings sync across PCs

Turn on "Sync settings across PCs" in the "Settings" tab on each PC (OFF by default). Use the same account of the same browser on each PC and enable the browser's extension sync. Syncing between Chrome and Firefox is not possible.

Feature settings, the channel blocklist and blocked words are synced. For the same item, the newer update wins (the blocked words are one item as a whole list). Authentication, color history, selected tabs and the like stay on each device. If syncing fails, press "Retry sync".

### Export and import settings

Save a JSON file with "Export" in the "Settings" tab, and load it with "Import" after choosing the file and reviewing its contents. You can also move settings between Chrome and Firefox. Keys not included keep their current values. Invalid files and files larger than 5 MB are not loaded.

---

## 🔒 Privacy

- **Normal processing stays on-device** — external communication is limited to seven exceptions: Instagram / TikTok / X image retrieval, Send to Gemini Notebook, the contact form, optional settings sync, additional YouTube page and image retrieval, Amazon Subscribe & Save price retrieval, and Google Photos cleanup
- **Personal information only for support** — the email address and message you enter are sent to Kagayoi Support only when you submit them
- **Opt-in by design and open source** — only what you enable runs, and anyone can inspect the code

See the [Privacy Policy](docs/privacy-policy.en.md) for details.

---

## 🛡️ Permissions

| Permission | Why |
|------------|-----|
| `activeTab` | Operate on the active tab from the popup (Volume Booster, Loupe, etc.) |
| `storage` | Save settings and optionally sync them between PCs |
| `offscreen` / `tabCapture` (Chrome / Edge only) | Audio processing for the Volume Booster that continues after the popup closes, and capturing tab audio |
| `host_permissions: <all_urls>` | Ensures the Loupe can capture the screen (the effective scope is the same as the content script injection) |

On Firefox, an additional "personal communications" (`personalCommunications`) permission is requested before sending an inquiry. See the [Privacy Policy](docs/privacy-policy.en.md#permission-usage) for details.

---

## 🐛 Troubleshooting

| Symptom | Action |
|---------|--------|
| **A setting doesn't take effect** | Re-open the popup. If it still fails, reload the extension with 🔄 |
| **YouTube sidebar still shows Shorts** | Check that the 4 Shorts sub-features (shelf / chip / sidebar / button) under YouTube Enhancements are each ON |
| **Volume Booster has no effect (Chrome)** | It starts automatically when you open the popup only if the master toggle is ON, the settings are not neutral, and the active tab is playing sound. Play audio, then turn on the master toggle in the popup and change the volume. Boosted tabs show a "This tab is being shared" banner (a tabCapture behavior) |
| **Volume Booster has no effect (Firefox)** | Click or otherwise interact with the page once, then play the video. If it still has no effect after changing settings, reload the page |

---

## 🛠️ For developers

Build / test / CI / architecture details are in [CONTRIBUTING.md](CONTRIBUTING.md), LLM-oriented working conventions are in [AGENTS.md](AGENTS.md), and the design source of truth is [DESIGN.md](DESIGN.md).

## 📄 License

[MIT License](LICENSE)
