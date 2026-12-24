# Crowd recordings — provenance, licences and what was done to them

**Every crowd sound in the game is a real recording of a real crowd.** Nothing here is synthesised,
sampled-from-a-synth or AI-generated. All six come from **Freesound** sounds whose own sound pages
were read (the licence line on each page) when the file was downloaded: each one is
**CC0 1.0 Universal (public domain dedication)** — <https://creativecommons.org/publicdomain/zero/1.0/> —
so **no attribution is required** and no share-alike attaches to anything else in the bundle. The
credits below are given because the recordists deserve them.

The engine still ships the old *synth* crowd in `src/audioWorld.ts` as an offline fallback: if any of
these files cannot be fetched or decoded, that role falls back to the synthesised buffer and the game
never loses its crowd (measured: all six blocked over CDP → the synth crowd plays, 0 console errors).

## The six files

| file | role in the game | source recording | author | licence | source URL |
|---|---|---|---|---|---|
| `murmur.mp3` | the ambient bed under a run (loops) | *CRWDReac-SOCCER_Millerntor Stadium Crowd Reaction General Ambience 01* | itmightgetloud (Philipp Feit) | CC0 1.0 | <https://freesound.org/people/itmightgetloud/sounds/829454/> |
| `swell.mp3` | the "crowd is interested" bed — the air-time swell brings it up (loops) | *AF Crowd Cheer Clapping LOOP* | mglennsound | CC0 1.0 | <https://freesound.org/people/mglennsound/sounds/678542/> |
| `gasp.mp3` | a collective gasp (saves, near-misses) | *Crowd shock* | deleted_user_2104797 | CC0 1.0 | <https://freesound.org/people/deleted_user_2104797/sounds/324898/> |
| `ohhh.mp3` | the deflated "ohhh" (the truck ends on its lid) | *crowd `oh - - disappointed* | mrrap4food | CC0 1.0 | <https://freesound.org/people/mrrap4food/sounds/619007/> |
| `roar.mp3` | the house coming off its seats (~4.2 s including its own tail) | *R08-24-Large Crowd Screaming and Whistling* | craigsmith | CC0 1.0 | <https://freesound.org/people/craigsmith/sounds/480725/> |
| `roarBig.mp3` | the big one — flips and monster air (~5.3 s including its own tail) | *R08-24-Large Crowd Screaming and Whistling* | craigsmith | CC0 1.0 | <https://freesound.org/people/craigsmith/sounds/480725/> |

## What was cut out of each recording, and what was done to it

Every cut is mono (the game's crowd bus is mono), and every one of them is a **window of the original
recording** — no pitch shifting, no time stretching, no resynthesis, no layering of different crowds
over each other.

| file | cut from the source | length | processing |
|---|---|---|---|
| `murmur.mp3` | 306.5-318.1 s (9 s loop, 1.6 s equal-power wrap crossfade) | 8.955 s | high-pass 110 Hz (2-pole); low shelf +8 dB @ 250 Hz; high shelf +2 dB @ 3000 Hz; equal-power wrap crossfade 1.6 s, loop point nudged to the smallest adjacent-sample step in a 60 ms window; memoryless soft limiter at threshold 0.40 of peak (the top of the waveform only) to reach the synth buffer's active RMS |
| `swell.mp3` | 14.0-21.2 s (6 s loop, 1.2 s equal-power wrap crossfade) | 5.941 s | high-pass 110 Hz (2-pole); low shelf +7 dB @ 250 Hz; high shelf +2 dB @ 3000 Hz; equal-power wrap crossfade 1.2 s, loop point nudged to the smallest adjacent-sample step in a 60 ms window; memoryless soft limiter at threshold 0.26 of peak (the top of the waveform only) to reach the synth buffer's active RMS |
| `gasp.mp3` | 0.52-2.07 s (one gasp) | 1.55 s | high-pass 100 Hz (2-pole); low shelf +6 dB @ 300 Hz; high shelf +2.5 dB @ 3000 Hz; fade in 4 ms / out 550 ms; no limiting at all (dynamics untouched) - the level is set by the gain trim below |
| `ohhh.mp3` | 0.22-2.17 s (one ohhh) | 1.95 s | high-pass 100 Hz (2-pole); low shelf +6 dB @ 300 Hz; high shelf +2.5 dB @ 3000 Hz; fade in 20 ms / out 550 ms; no limiting at all (dynamics untouched) - the level is set by the gain trim below |
| `roar.mp3` | 52.25-56.40 s (4.15 s) | 4.15 s | high-pass 100 Hz (2-pole); low shelf +6 dB @ 300 Hz; high shelf +2.5 dB @ 3000 Hz; fade in 10 ms / out **60 ms**; no limiting at all (dynamics untouched) - the level is set by the gain trim below. **The release is the graph's** (`CROWD_VOICE_ENV` in `src/audio.ts`): the clip was re-cut 2.45 -> 4.15 s so the 1.9 s fall-away has material under it, and the bake keeps only a 60 ms fade to a hard zero |
| `roarBig.mp3` | 59.75-65.05 s (5.30 s) | 5.30 s | high-pass 100 Hz (2-pole); low shelf +6 dB @ 300 Hz; high shelf +2.5 dB @ 3000 Hz; fade in 10 ms / out **60 ms**; no limiting at all (dynamics untouched) - the level is set by the gain trim below. **The release is the graph's** (`CROWD_VOICE_ENV` in `src/audio.ts`): the clip was re-cut 3.45 -> 5.30 s so the 1.9 s fall-away has material under it, and the bake keeps only a 60 ms fade to a hard zero |

## Levels: how each recording was matched to the buffer it replaced

The crowd is not a fader — it is a **tier table** (`CROWD_TIERS` in `src/audio.ts`) plus two beds, and
every gain in it was tuned against the synthesised buffers that used to play. So a recording has to be
as loud *as a reaction* as the buffer it replaces, or the whole measured mix moves.

The measure used is **active RMS**: the RMS of the 50 ms frames within 10 dB of the loudest frame —
i.e. the level of the part of the buffer that is actually loud, which is what decides whether you can
hear the roar over the engine. (Whole-buffer RMS would have been wrong: a real recording has a longer,
quieter tail than a baked one, so matching it would have made every reaction quieter.)

| file | decoded active RMS | synth buffer it replaces | trim in `crowd.json` | peak | crest |
|---|---|---|---|---|---|
| `murmur.mp3` | 0.2186 | 0.2300 | ×1.052 (+0.44 dB) | 0.936 | 4.28 |
| `swell.mp3` | 0.1998 | 0.2100 | ×1.051 (+0.43 dB) | 0.877 | 4.39 |
| `gasp.mp3` | 0.2393 | 0.4065 | ×1.699 (+4.60 dB) | 0.939 | 6.29 |
| `ohhh.mp3` | 0.2373 | 0.3558 | ×1.499 (+3.52 dB) | 0.940 | 5.35 |
| `roar.mp3` | 0.2774 | 0.3362 | ×1.212 (+1.67 dB) | 0.954 | 3.44 |
| `roarBig.mp3` | 0.2523 | 0.3157 | ×1.251 (+1.94 dB) | 0.929 | 3.69 |

The trim is applied in `src/audio.ts` (`crowdGain()`), **only** to roles served by a real recording: a
role that fell back to the synth bake plays at the untrimmed gain, because the synth buffer was already
normalised here.

The two beds needed no limiter trim at all: the limiter already put them at the synth buffer's own
level, so their only trim is the ×1.05 the MP3 + reduced-rate decode costs them. The bed gains in
`update()` (`0.120` murmur, `0.135` swell) are untouched.

## How they were baked (reproducible)

`bake.py` in the audio scratch tree (`scratch/mj/crowd/bake.py`):

1. `ffmpeg` decodes the source to mono f32 at 44.1 kHz, the window is cut;
2. biquad EQ (RBJ cookbook: 2-pole high-pass, low shelf, high shelf) — see the table above;
3. beds: equal-power wrap crossfade, with the loop point nudged up to 60 ms to the place where the
   recording's own adjacent-sample step is smallest, so the join cannot click on a transient;
   reactions: short fade in, longer fade out, no limiting at all;
4. the soft limiter: `|x| > thr → thr + (1-thr)·tanh((|x|-thr)/(1-thr))`, **memoryless** (no release
   time, so a noise signal cannot pump). Driven only until the active RMS reaches the target — the
   body of the signal below the threshold is untouched;
5. beds are decimated to 22.05 kHz (`decodeAudioData` in the game resamples to 24 kHz and the browser
   band-limited resamples it back up — the crowd has nothing above ~4 kHz, so this is transparent and
   halves the RAM);
6. `libmp3lame`: beds 64 kbps mono, reactions 96 kbps mono. Total **279,143 bytes (273 KB)** for the
   six files, + 7 KB of `crowd.json` manifest.

## Loop seams (measured on the DECODED buffer, i.e. what the game actually loops)

`headDb` / `tailDb` = the RMS of the first / last 20 ms against the body RMS; `wrapStep` = the
sample-to-sample step across the loop point against the buffer's own 99th-percentile step.

| file | length | headDb | tailDb | wrapStep | p99Step | wrapVsP99 |
|---|---|---|---|---|---|---|
| `murmur.mp3` | 8.955 s | +0.92 dB | +0.23 dB | 0.00339 | 0.20445 | 0.02 |
| `swell.mp3` | 5.941 s | -0.31 dB | +0.81 dB | 0.03683 | 0.23046 | 0.16 |

A `wrapVsP99` well under 1 means the loop point is *smoother* than 99 % of the recording's own sample
steps — there is no click and no level hole at the join.

## Not used (and why)

* **OpenGameArt, "Free Crowd Cheering Sounds" by Gregor Quendel** (<https://opengameart.org/content/free-crowd-cheering-sounds>,
  **CC-BY 4.0**) — 11 MP3s in a 20 MB zip; good material ("Ambience", "Ambience and cheering", "Strong
  cheering", "Soft cheering and chatter"), and it *is* usable with attribution, but every role here
  could be filled from CC0, so nothing in the bundle needs a credit obligation. Measured for
  comparison: RMS −15.6 to −18.7 dBFS, 0 % of energy below 315 Hz, 40-49 % in the 800 Hz third-octave.
* **Freesound "Medium crowd cheering 02" (misjoc), "AF Crowd Cheer Natural Ending" (mglennsound),
  "crowd large cheer arena hockey" (kyles), "Small Crowd Gasps" (craigsmith), "Group Ooh Aah"
  (CHallSmith)** — all CC0 and all checked (stats in `scratch/mj/crowd/out/bake_dry.json`), but their
  crest factors after a normalising limit were too high to reach the synth buffers' active RMS without
  audibly squashing them: 0.20-0.31 active RMS at peak 0.985 against a target of 0.32-0.41. The ones
  that shipped were picked by measuring *density*, not by their titles.
* **Wikimedia Commons "large-crowd-medium-distance-stereo"** — could not be fetched/verified from this
  machine (the Commons API was rate-limiting and the direct file URL 404'd), so it is not used.

## Licence summary

| source | author | licence | obligation |
|---|---|---|---|
| <https://freesound.org/people/itmightgetloud/sounds/829454/> | itmightgetloud (Philipp Feit) | CC0 1.0 | none (CC0 1.0) |
| <https://freesound.org/people/mglennsound/sounds/678542/> | mglennsound | CC0 1.0 | none (CC0 1.0) |
| <https://freesound.org/people/deleted_user_2104797/sounds/324898/> | deleted_user_2104797 | CC0 1.0 | none (CC0 1.0) |
| <https://freesound.org/people/mrrap4food/sounds/619007/> | mrrap4food | CC0 1.0 | none (CC0 1.0) |
| <https://freesound.org/people/craigsmith/sounds/480725/> | craigsmith | CC0 1.0 | none (CC0 1.0) |

Every source is CC0 1.0 Universal: <https://creativecommons.org/publicdomain/zero/1.0/> — no
attribution required, no share-alike, commercial use permitted. These files and this document ship in
the built game (`public/` is copied verbatim), so the record travels with the audio.
