const {createClient, safeError} = require('./client');

// Retry the selected model only; no deadline or model/provider switching.
function createResilientClient(config, dependencies = {}) {
  const factory = dependencies.createClient || createClient;
  const sleep = dependencies.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const random = dependencies.random || Math.random;
  const warn = dependencies.warn || console.warn;
  const {provider, apiKey, model, apiUrl} = config;
  const maxAttempts = 4;
  const client = factory({provider, apiKey, model, apiUrl});
  return {async generateContent(input) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try { return await client.generateContent(input); }
      catch (error) {
        const diagnostic = safeError(error);
        if (attempt === maxAttempts - 1 || !(diagnostic.status === 429 || diagnostic.status >= 500)) throw diagnostic;
        const retry = attempt + 1;
        const base = diagnostic.status === 429 ? 30000 : 1000;
        const ceiling = Math.min(30000, base * (2 ** (retry - 1)));
        const delay = Math.floor(ceiling / 2 + random() * ceiling / 2);
        warn(`AI temporarily unavailable; retrying the selected model after ${delay}ms (attempt ${attempt + 2}/${maxAttempts}).`);
        await sleep(delay);
      }
    }
  }};
}
module.exports = {createResilientClient};
