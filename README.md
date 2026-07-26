# llmLoadBalancer

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white&style=for-the-badge)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=node.js&logoColor=white&style=for-the-badge)
![npm](https://img.shields.io/badge/npm-CB3837?logo=npm&logoColor=white&style=for-the-badge)

## About

**llmLoadBalancer** is a **TypeScript** library published to the GitHub Package Registry that distributes requests across multiple LLM provider APIs — including OpenAI, Claude, Gemini, Groq, Cohere, Mistral, and others — using configurable routing strategies. It provides a single unified interface for multi-provider LLM calls with built-in health monitoring, automatic retries, and dynamic provider management.

## Features

- Four routing strategies: round-robin, failover, weighted, and custom
- Support for 9+ providers: OpenAI, Claude, Gemini, Cohere, Mistral, Perplexity, Ollama, Together, and Groq
- Built-in health checks with automatic failover to healthy providers
- Per-provider and global statistics tracking (request counts, success rates, average latency)
- Automatic retries with exponential backoff on provider failure
- Dynamic provider management — add or remove providers at runtime without restarting
- Auto-configuration mode that detects available API keys from environment variables
- Extensible via a `BaseProvider` abstract class for custom provider implementations

## Technology Stack

- **Language**: TypeScript
- **Runtime**: Node.js
- **Distribution**: npm (GitHub Package Registry)
