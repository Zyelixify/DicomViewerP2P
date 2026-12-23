# DicomViewerP2P

A Windows desktop app that sends DICOM studies directly from one computer to another over a local network, with no server and no install. The receiver can start reviewing a study while it is still arriving.

It is the prototype for my B.Sc. thesis in Health Informatics at Deggendorf Institute of Technology (THD), _Evaluating the Clinical Utility of Peer-to-Peer DICOM Streaming as an Alternative to Informal Data Sharing Workflows_ (2026).

> **Research prototype. Not a medical device and not for diagnostic use.** Transfers are not encrypted and peers are not authenticated, so use it only with de-identified data on a network you trust.

![A head CT series open in the viewer](docs/viewer.png)

## Why

Clinicians without easy access to a PACS often share images over messaging apps or physical media. In the thesis survey, 22 of 31 respondents said they use instant messaging when no PACS is available. This project tests whether a small app on the local network can do the job while keeping the full DICOM study.

## Results

From the thesis evaluation, mostly between two Windows laptops on a mobile hotspot:

| Measure                       | Result                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| Transfer runs                 | 18 (8 sending, 10 receiving), none failed, all 100% complete                           |
| Largest study                 | 591 MB, 1,793 instances                                                                |
| Median throughput             | 231 Mbps sending, 99 Mbps receiving                                                    |
| Study visible to the receiver | 45 ms after the transfer starts (median)                                               |
| Early review                  | Used in 6 of 10 receiving runs, starting with about 30% of the study received (median) |

The workflow was also assessed with a survey of 31 clinicians, mostly radiologists, and hands-on testing by 4 radiologists. They found it clearly better than physical media, and a stronger option than messaging apps when both computers are on the same network. Their main criticism was that the viewer is too basic for real clinical review.

## Features

![Sending studies to another computer](docs/transfer.png)

- **Peer discovery:** computers on the same network find each other through UDP broadcast.
- **Direct transfer:** studies are sent over TCP in 512 KB chunks. The receiver has to turn on receiving and accept each offer.
- **Integrity check:** every file is verified with SHA-256; missing chunks or hash mismatches trigger a resend up to three times.
- **Progressive review:** new images appear in the viewer as they arrive.
- **Viewer:** series browser with thumbnails, scrolling through images, and window/level by dragging.
- **Evaluation log:** timings and completeness for each session can be exported as JSON.

## Limitations

- Works over a local network only.
- No encryption, user accounts or peer authentication.
- An interrupted transfer has to be started again.
- The viewer has no measurements, multiplanar reconstruction or side-by-side comparison.

## Getting started

You need Node.js 20.19 or newer.

```bash
git clone https://github.com/Zyelixify/DicomViewerP2P.git
cd DicomViewerP2P
npm install
npm run dev
```

### Try a transfer on one computer

Build once, then start two instances in separate terminals:

```bash
npm run build
npx electron . --instance-id=alpha --transfer-port=37862
npx electron . --instance-id=beta --transfer-port=37863
```

Between two computers, allow UDP 37861 and TCP 37862 through the firewall.

### Checks

```bash
npm run verify        # typecheck, lint, and unit tests
npm run format:check  # Prettier formatting check
```

### Package for Windows

```bash
npm run dist:portable   # single .exe, no install
npm run dist:win        # installer
```

The output goes to `release/`.

## How it works

```
┌─────────────────────────┬────────────────────────────────────┐
│   Main process (Node)   │   Renderer process (Chromium)      │
├─────────────────────────┼────────────────────────────────────┤
│  • UDP peer discovery   │  • React UI                        │
│  • TCP file transfer    │  • Cornerstone3D viewer            │
│  • DICOM folder scan    │  • Series browser and thumbnails   │
│  • Evaluation metrics   │  • Discovery and transfer dialogs  │
└─────────────────────────┴────────────────────────────────────┘
          ↕  IPC through a context-isolated preload bridge
```

The renderer has no direct access to files or the network. Everything goes through the main process, which only reads files from folders the user opened or studies that were received.

```
Sender                           Receiver
  │ ←─────────── hello ──────────→ │
  │ ── studyOffer ───────────────→ │
  │ ←───────────────── studyAccept │
  │ ←───────────── manifestRequest │
  │ ── manifestResponse ─────────→ │
  │ ── fileOffer ────────────────→ │
  │ ── fileChunkBinary (x N) ────→ │
  │ ── fileComplete (SHA-256) ───→ │
  │ ←─────────── fileChunkRequest  │  (on missing chunks or hash mismatch)
  │        (repeat per file)       │
```

**Built with** Electron 34, React 18, TypeScript, Cornerstone3D 4.17, dicom-parser and electron-vite.
