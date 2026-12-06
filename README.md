# Ergo Harness

A responsive, chat-first web app for Amazon Ergo 1.0 using Puter.js.

## Features in this first version
- Responsive chat interface for phones, tablets and desktops
- Amazon Ergo 1.0 (`amazon/ergo-1.0`) through Puter.js
- Streaming chat responses
- Multiple conversations saved in browser local storage
- Stop generation, copy responses, starter prompts
- Agent mode placeholder (disabled until the agent engine is implemented)
- GitHub Actions build workflow

## Run locally
```bash
npm install
npm run dev
```

## Build
```bash
npm run build
npm run preview
```

## Deploy with GitHub Pages
1. Create a GitHub repository and push this project.
2. In **Settings → Pages**, choose **GitHub Actions** as the source.
3. Add the official Vite GitHub Pages deployment workflow or configure the repository Pages workflow to publish `dist/`.
4. Ensure the Vite `base` setting matches the repository path if deploying to a project page.

The included workflow validates and builds the project, then uploads `dist/` as an artifact. It does not publish to Pages yet.

## AI access and privacy
The app uses the Puter.js browser SDK. Sign in to your Puter account when prompted. Puter user-pays means the app developer does not host an AI API key; the user's Puter account governs their AI usage and any applicable allowance or charges. Do not describe this as unlimited free personal inference.

## Current limitations
- No agent tools, terminal, file editing or GitHub repository control yet.
- Conversation history is stored only in the current browser's local storage.
- The first version relies on Puter.js being available and the browser being online.
- Do not add private GitHub tokens to frontend code.
