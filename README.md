# cf_ai_memory_coach

`cf_ai_memory_coach` is a Cloudflare-native AI application built for the assignment. It provides a coaching-style chat experience with persistent session memory and background memory extraction.

## Features

- `LLM`: Workers AI with `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
- `Workflow / coordination`: Cloudflare Workflows plus Worker route orchestration
- `User input`: browser chat UI with optional voice input using Web Speech API
- `Memory / state`: Durable Object backed session state and workflow-generated memory summaries

## How It Works

The app lets a user talk to an AI coach about goals, preferences, and constraints.

- Chat messages are sent to a Cloudflare Worker.
- The Worker stores the session inside a Durable Object.
- Workers AI generates the assistant reply.
- After enough conversation context is available, or when triggered manually, a Cloudflare Workflow runs in the background.
- The Workflow summarizes durable memory from the conversation and writes it back to the session.
- The frontend shows the live chat, extracted memory, and workflow status.

## Tech Stack

- Cloudflare Workers
- Cloudflare Workers AI
- Durable Objects with SQLite-backed storage
- Cloudflare Workflows
- Static frontend assets served by the Worker

## Project Structure

- `src/index.ts`: Worker entrypoint, API routes, Durable Object, Workflow
- `public/index.html`: app shell
- `public/app.js`: frontend logic
- `public/styles.css`: frontend styling
- `PROMPTS.md`: AI prompts used in the app and during implementation

## Run Locally

### Prerequisites

- Node.js 20+
- Cloudflare account
- Wrangler authenticated with:

```bash
npx wrangler login
```

### Install

```bash
npm install
```

### Start local development

```bash
npm run dev
```

Wrangler will print the local development URL.

### Type check

```bash
npm run check
```

## Deploy

```bash
npm run deploy
```

This uses the configuration in `wrangler.jsonc`, including:

- Workers AI binding
- Durable Object binding and migration
- Workflow binding
- static asset binding

## Demo Guide

To test the app:

1. Open the local or deployed URL.
2. Start chatting with the coach about a goal you want help with.
3. Add preferences and constraints over a few turns.
4. Wait for the automatic memory workflow, or click `Refresh memory`.
5. Review the generated memory summary and workflow status in the sidebar.

## Assignment Notes

- The project is designed to satisfy all required AI app components from the assignment.
- `PROMPTS.md` contains the prompts used.
- The repository should be submitted with a `cf_ai_` prefix.
