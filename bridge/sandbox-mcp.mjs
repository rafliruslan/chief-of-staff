#!/usr/bin/env node
/**
 * MCP server: build and test an agent's work tree in a throwaway Linux VM.
 * See sandbox-tools.mjs. Config: sandbox.json in SANDBOX_CONFIG_DIR
 * (default ~/.config/agentic-browser-tara), or SANDBOX_FILE.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadSandboxConfig, toolsFor, callTool } from './sandbox-tools.mjs';

const dir = process.env.SANDBOX_CONFIG_DIR || join(homedir(), '.config', 'agentic-browser-tara');
const config = loadSandboxConfig(await readFile(process.env.SANDBOX_FILE || join(dir, 'sandbox.json'), 'utf8'));
const tools = toolsFor(config);

const server = new Server({ name: 'sandbox', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => callTool(req.params.name, req.params.arguments || {}, { config }));
await server.connect(new StdioServerTransport());
