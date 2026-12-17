#!/usr/bin/env node
import { io } from "socket.io-client";
import axios from "axios";
import pups from "./pupetter/pupetter.js";
import runLighthouse from './lighthouse.js';

const SERVER = process.env.STACKMINT_SERVER || "http://localhost:5000";
const socket = io(SERVER);

function fillWithAI(fields: any[]): Promise<{ key: string; value: string }[]> {
  return new Promise((resolve) => {
    socket.timeout(20000).emit("ai-fill", fields, (err: any, values: any) => {
      resolve(err || !Array.isArray(values) ? [] : values);
    });
  });
}

socket.on("connect", () => console.log("Connected to StackMint server"));

socket.on("paired", ({ code }) => {
  console.log("\nYour agent code:", code);
  console.log("Paste this code into StackMint to scan your localhost.\n");
});

socket.on("run-scan", async ({ url }, callback) => {
  try {
    const host = new URL(url).hostname;
    if (host !== "localhost" && host !== "127.0.0.1") {
      return callback({ error: "Agent only scans localhost" });
    }

    let status;
    const start = Date.now();
    try {
      const res = await axios.get(url, { timeout: 10000 });
      status = { isUp: true, statusCode: res.status, responseTimeMs: Date.now() - start };
    } catch (e: any) {
      status = {
        isUp: false,
        statusCode: e.response?.status ?? null,
        responseTimeMs: Date.now() - start,
        error: e.message,
      };
    }

    if (!status.isUp) {
      return callback({
        url,
        status,
        api: [],
        forms: [],
        perfomance: null,
        crawlFailed: true,
        lighthouseFailed: true,
      });
    }

    let perfomance = null;
    let lighthouseFailed = false;
    try {
      console.log("Running Lighthouse...");
      perfomance = await runLighthouse(url);
    } catch (e: any) {
      lighthouseFailed = true;
      console.log("Lighthouse failed:", e.message);
    }

    let api: any[] = [];
    let forms: any[] = [];
    let crawlFailed = false;
    try {
      console.log("Crawling and testing forms with AI-generated data...");
      const crawl = await pups(url, fillWithAI);
      api = crawl.results;
      forms = crawl.allFormResults;
    } catch (e: any) {
      crawlFailed = true;
      console.log("Crawl failed:", e.message);
    }

    console.log("Scan finished");
    callback({ url, status, api, forms, perfomance, crawlFailed, lighthouseFailed });
  } catch (e: any) {
    callback({ error: e.message });
  }
});

socket.on("disconnect", () => console.log("Disconnected from server"));
socket.on("connect_error", (err) => console.log("Cannot reach server:", err.message));