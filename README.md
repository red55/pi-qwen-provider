# red55-pi-qwen-provider

A Pi extension to use Qwen AI models via OAuth authentication with qwen.ai.

## Installation

```
pi -p npm:red55-pi-qwen-provider
```

Or via GitHub:

```
pi -p git:github.com/red55/pi-qwen-provider
```

## Features

- **OAuth Authentication**: Sign in with your qwen.ai account — choose the free tier (1,000 requests/day) or a paid Qwen Subscription (Plus/Pro plan)
- **Automatic Token Refresh**: Tokens are automatically refreshed when expired
- **Multiple Models**: Access to Qwen3 Coder Plus, Qwen3 Coder Flash, and more
- **Vision Support**: Some models support image input
- **Reasoning Models**: Extended thinking support for certain models

## Requirements

No external requirements! Just install and login.

## Usage

### 1. Install the extension

```
pi -p npm:red55-pi-qwen-provider
```

### 2. Login with OAuth (recommended)

```
pi
/login qwen-ai
```

You will be asked how to sign in: **Free tier — 1,000 requests/day** (any qwen.ai account) or **Qwen Subscription — paid Plus/Pro plan** (requires an active paid plan). A browser window opens for you to approve the sign-in. Older pi versions without the selection prompt default to the free tier.

### 3. Use a model

```
pi --provider qwen-ai --model qwen3-coder-plus
```

Or select interactively:

```
pi
# Then select qwen-ai provider and a model
```

## Available Models

- **qwen3-coder-plus** - Advanced coding model (1M context)
- **qwen3-coder-flash** - Fast coding model (1M context)
- **qwen3-32b** - Large model with reasoning
- **qwen2.5-vl-32b-instruct** - Vision model for images
- **qwen-plus** - General purpose model
- **qwen3-8b** - Lightweight model

## Authentication

### OAuth (Recommended)

`/login qwen-ai` asks how you want to sign in:

- **Free tier** — 1,000 requests/day with any qwen.ai account. Models are served from `portal.qwen.ai`.
- **Qwen Subscription** — requires an **active paid Plus/Pro plan**. Models are served from `api.qwen.ai` via a live model catalog. Free accounts get a clear error pointing to the free tier or to https://chat.qwen.ai/?memberPlan=qwen_code to activate a plan.

```
/login qwen-ai
```

Older pi versions without the selection prompt default to the free tier. Credentials stored before the choice existed keep working as free tier.

### API Key (Alternative)

If you prefer to use Dashscope API directly:

```bash
export DASHSCOPE_API_KEY=sk-xxxxxxxxxxxxxxxx
```

Get your API key from: [Dashscope Console](https://dashscope.console.aliyun.com/)

## License

MIT
