const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyAiEndpoint,
  isLocalAiHostname
} = require('../../src/shared/ai-endpoint-policy');

test('classifies loopback and private-network AI endpoints as local', () => {
  for (const endpoint of [
    'http://localhost:1234/v1',
    'http://api.local:1234/v1',
    'http://127.0.0.1:11434/v1',
    'http://10.0.0.8:8080/v1',
    'http://172.16.0.8:8080/v1',
    'http://192.168.1.8:8080/v1',
    'http://169.254.2.3:8080/v1',
    'http://[::1]:8080/v1',
    'http://[fd12:3456::8]:8080/v1',
    'http://[fe80::8]:8080/v1'
  ]) {
    const result = classifyAiEndpoint(endpoint);
    assert.equal(result.valid, true, endpoint);
    assert.equal(result.isLocal, true, endpoint);
    assert.equal(result.requiresHttpConfirmation, false, endpoint);
  }
  assert.equal(isLocalAiHostname('host.docker.internal'), true);
});

test('requires confirmation for public or ambiguous HTTP origins only', () => {
  for (const endpoint of [
    'http://api.example.com/v1',
    'http://203.0.113.8:8080/v1',
    'http://llm.internal.example/v1'
  ]) {
    const result = classifyAiEndpoint(endpoint);
    assert.equal(result.valid, true, endpoint);
    assert.equal(result.isLocal, false, endpoint);
    assert.equal(result.requiresHttpConfirmation, true, endpoint);
  }
  const https = classifyAiEndpoint('https://api.example.com/v1');
  assert.equal(https.requiresHttpConfirmation, false);
  assert.equal(classifyAiEndpoint('file:///tmp/provider').valid, false);
});
