import lighthouse from "lighthouse";
import * as chromeLauncher from "chrome-launcher";


export default async function runLighthouse(url: string) {
  const chrome = await chromeLauncher.launch({
    chromeFlags: ["--headless"],
  });

  try {
    const result = await lighthouse(url, {
      output: "json",
      onlyCategories: ["performance"],
      port: chrome.port,
      throttlingMethod: "provided"
    });

    if (!result) {
      throw new Error("Lighthouse failed to return a result");
    }

    // console.log(result)

    const performance = result.lhr.categories?.performance?.score;

if (performance == null) {
  console.log("Lighthouse runtime error:", result.lhr.runtimeError);
  throw new Error("Performance score is unavailable");
}

    return {
      performance: performance * 100,

      firstContentfulPaint:
        result.lhr.audits["first-contentful-paint"]?.numericValue ?? 0,

      largestContentfulPaint:
        result.lhr.audits["largest-contentful-paint"]?.numericValue ?? 0,

      totalBlockingTime:
        result.lhr.audits["total-blocking-time"]?.numericValue ?? 0,
    };
  } finally {
  try {
    await chrome.kill();
  } catch (cleanupError) {
    console.warn("Chrome cleanup warning (safe to ignore):", cleanupError);
  }
}
}