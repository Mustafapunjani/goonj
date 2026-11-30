# Goonj: every phone is a speaker

One device starts a party, everyone else joins with a 5-letter code or QR, and every device plays the same song at the same moment. You can play songs you upload or YouTube links.

## Deploy on Vercel (about 10 minutes, free plan works)

### 1. Put the project on Vercel
**Option A, GitHub:** push this folder to a GitHub repo. On vercel.com choose **Add New → Project**, import the repo, leave Framework Preset as **Other**, then click **Deploy**.

**Option B, no GitHub:** in this folder run `npx vercel`, log in, and accept the defaults.

The site opens, but creating a party shows "Database not connected" until you finish step 2.

### 2. Add the database (party state)
1. Open your project on vercel.com, go to **Storage**, then **Create Database**, and choose **Upstash for Redis**.
2. Pick the **Free** plan and the region closest to you (for example Mumbai).
3. **Connect** it to this project. Keep the default environment variable names.

### 3. Add file storage (uploaded songs)
1. Go to **Storage → Create → Blob**.
2. Set access to **Public**.
3. Tick **"Add a read-write token env var to this connection"** (required for uploads), then click **Create**.

Skip this step if you only want YouTube links. Uploads will show a message instead.

### 4. Redeploy
Go to **Deployments**, open the **⋯** menu on the latest deployment, and choose **Redeploy**. New storage settings only apply after a redeploy.

Now open your site, start a party and share the QR.

### Free-plan limits to know
- **Polling:** each device checks the party about once a second. A party of 8 devices for 3 hours makes roughly 85,000 requests, so a few parties a month fit comfortably within free limits.
- **Redis:** the Upstash free plan includes 500K commands a month. Goonj shares reads between devices to stay well under that.
- **Blob:** Vercel Blob on Hobby includes 1 GB of storage and 10 GB of downloads a month. Every device downloads each song, so one 5 MB song on 8 phones uses 40 MB. YouTube songs use none.
- **Cleanup:** uploaded songs delete themselves after 2 days, and parties expire 24 hours after their last change.

## Run it locally (no setup)
```bash
npm install
npm run dev        # http://localhost:3000
```
Local mode keeps parties in memory and saves uploads to `.local-media/`. Phones on the same WiFi can join at `http://<your-computer-ip>:3000`.

## How the sync works
1. **Clock sync:** each device asks the server for its time several times and keeps the fastest replies. This works out how far its clock is from the server's.
2. **Scheduled start:** when the host presses play, the party state says "second 0 of this song is heard at server time T". T is 2.5 s ahead so every device hears about it in time.
3. **Uploaded songs:** each device schedules the song on its own audio clock with Web Audio, which is sample-accurate. It checks for drift every 2 s and re-aligns if it's more than 30 ms off.
4. **YouTube songs:** these play through YouTube's official embedded player. Goonj seeks the player to the right spot and learns each phone's seek delay, so devices usually land within about 0.1 s of each other.
5. **Timing slider:** Bluetooth speakers add a delay that browsers can't detect. The host plays test clicks, and each person slides their device until the clicks line up.

## YouTube notes
- The video must stay visible on each screen (YouTube's rules). Goonj uses YouTube's official player only.
- Some videos (often official music videos) block playback on other sites. Goonj tells you and you can skip.
- If an ad plays on one phone, that phone catches up after the ad.
- On iPhone, if the video doesn't start, tap it once.

## Files
- `api/index.js`: the single Vercel Function (clock, party actions, uploads, QR)
- `lib/room.js`: party rules (host controls, playback state)
- `lib/store.js`: Redis storage with safe concurrent updates (in-memory when local)
- `lib/youtube.js`: YouTube link parsing and titles
- `public/`: the website (`app.js` has all the sync logic)
- `dev-server.js`: local test server
- `public/vendor/blob-client.js`: Vercel's upload library bundled for the browser (rebuild with `npm run build:vendor`)

Type `goonjDebug()` in the browser console to see clock offset, drift and positions.
