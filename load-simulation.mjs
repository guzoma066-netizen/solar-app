#!/usr/bin/env node
// Load Simulation Script - Phase N.7
// Simulates burst load to verify memory stability and error handling

import http from 'http';

const API_BASE = process.env.API_BASE || 'http://localhost:3001';
const BURST_SIZES = [100, 500, 1000];

// Test credentials (must exist in DB or use in-memory mode)
const TEST_TOKEN = process.env.TEST_TOKEN || 'test-token-123';

function makeRequest(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, API_BASE);
    const options = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${TEST_TOKEN}`,
        'X-Idempotency-Key': `load-test-${Date.now()}-${Math.random()}`,
      },
    };

    if (body) {
      const bodyStr = JSON.stringify(body);
      options.headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: data ? JSON.parse(data) : null,
        });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });

    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

async function createMovement(index) {
  return makeRequest('POST', '/movements', {
    provider_id: `provider-${index}`,
    provider_mode: 'PASSENGER',
    route: {
      origin: { lat: 40.7128, lng: -74.0060 },
      destination: { lat: 34.0522, lng: -118.2437 },
    },
    schedule: {
      departure_time: new Date(Date.now() + 3600000).toISOString(),
      arrival_time: new Date(Date.now() + 7200000).toISOString(),
    },
    capacity: { seats: 4 },
    flexibility: { time_window_minutes: 30 },
  });
}

async function createTask(index) {
  return makeRequest('POST', '/tasks', {
    service_type_id: `service-${index}`,
    origin: { lat: 40.7128, lng: -74.0060 },
    destination: { lat: 34.0522, lng: -118.2437 },
    requirements: { weight: 10, volume: 5 },
  });
}

async function proposeMatch(index) {
  return makeRequest('POST', '/matches/propose', {
    task_id: `task-${index}`,
    movement_id: `movement-${index}`,
  });
}

async function initiateEscrow(index) {
  return makeRequest('POST', '/escrow/initiate', {
    match_id: `match-${index}`,
    amount: 100.0,
  });
}

async function runBurst(size, operation, name) {
  console.log(`\n🚀 Starting ${name} burst: ${size} requests`);
  
  const startTime = Date.now();
  const startMem = process.memoryUsage();
  
  const promises = [];
  for (let i = 0; i < size; i++) {
    promises.push(
      operation(i).catch((err) => ({
        error: true,
        message: err.message,
      }))
    );
  }
  
  const results = await Promise.all(promises);
  
  const endTime = Date.now();
  const endMem = process.memoryUsage();
  
  const duration = endTime - startTime;
  const successCount = results.filter((r) => !r.error && r.status < 500).length;
  const errorCount = results.filter((r) => r.error || r.status >= 500).length;
  const conflictCount = results.filter((r) => r.status === 409).length;
  const authErrorCount = results.filter((r) => r.status === 401 || r.status === 403).length;
  
  const memGrowth = {
    heapUsed: ((endMem.heapUsed - startMem.heapUsed) / 1024 / 1024).toFixed(2),
    external: ((endMem.external - startMem.external) / 1024 / 1024).toFixed(2),
    rss: ((endMem.rss - startMem.rss) / 1024 / 1024).toFixed(2),
  };
  
  console.log(`✅ Completed in ${duration}ms`);
  console.log(`   Success: ${successCount}`);
  console.log(`   Errors (5xx): ${errorCount}`);
  console.log(`   Conflicts (409): ${conflictCount}`);
  console.log(`   Auth Errors (401/403): ${authErrorCount}`);
  console.log(`   Memory Growth: Heap ${memGrowth.heapUsed}MB, RSS ${memGrowth.rss}MB`);
  
  return {
    operation: name,
    size,
    duration,
    successCount,
    errorCount,
    conflictCount,
    authErrorCount,
    memGrowth,
  };
}

async function main() {
  console.log('🔬 PHASE N.7 — LOAD SIMULATION');
  console.log(`Target: ${API_BASE}`);
  console.log(`Burst sizes: ${BURST_SIZES.join(', ')}`);
  
  const allResults = [];
  
  for (const size of BURST_SIZES) {
    console.log(`\n${'='.repeat(60)}`);
    console.log(`BURST SIZE: ${size}`);
    console.log('='.repeat(60));
    
    // Movement creation
    const movementResult = await runBurst(size, createMovement, 'Movement Creation');
    allResults.push(movementResult);
    
    await new Promise((resolve) => setTimeout(resolve, 1000)); // 1s cooldown
    
    // Task creation
    const taskResult = await runBurst(size, createTask, 'Task Creation');
    allResults.push(taskResult);
    
    await new Promise((resolve) => setTimeout(resolve, 1000));
    
    // Match proposal (will likely fail due to non-existent IDs, but tests handler)
    const matchResult = await runBurst(size, proposeMatch, 'Match Proposal');
    allResults.push(matchResult);
    
    await new Promise((resolve) => setTimeout(resolve, 1000));
    
    // Escrow initiation (will likely fail due to non-existent IDs, but tests handler)
    const escrowResult = await runBurst(size, initiateEscrow, 'Escrow Initiation');
    allResults.push(escrowResult);
    
    await new Promise((resolve) => setTimeout(resolve, 2000)); // 2s cooldown between burst sizes
  }
  
  console.log(`\n${'='.repeat(60)}`);
  console.log('📊 SUMMARY');
  console.log('='.repeat(60));
  
  for (const result of allResults) {
    console.log(`\n${result.operation} (${result.size} requests):`);
    console.log(`  Duration: ${result.duration}ms`);
    console.log(`  Success: ${result.successCount}`);
    console.log(`  Errors (5xx): ${result.errorCount}`);
    console.log(`  Conflicts (409): ${result.conflictCount}`);
    console.log(`  Auth Errors: ${result.authErrorCount}`);
    console.log(`  Memory Growth: Heap ${result.memGrowth.heapUsed}MB, RSS ${result.memGrowth.rss}MB`);
  }
  
  const totalErrors = allResults.reduce((sum, r) => sum + r.errorCount, 0);
  const maxHeapGrowth = Math.max(...allResults.map((r) => parseFloat(r.memGrowth.heapUsed)));
  
  console.log(`\n${'='.repeat(60)}`);
  console.log('🎯 VERDICT');
  console.log('='.repeat(60));
  console.log(`Total 5xx Errors: ${totalErrors}`);
  console.log(`Max Heap Growth: ${maxHeapGrowth.toFixed(2)}MB`);
  
  if (totalErrors === 0) {
    console.log('✅ No unexpected 5xx errors');
  } else {
    console.log(`⚠️  ${totalErrors} unexpected 5xx errors detected`);
  }
  
  if (maxHeapGrowth < 100) {
    console.log('✅ Memory growth within acceptable bounds (<100MB)');
  } else {
    console.log(`⚠️  High memory growth detected: ${maxHeapGrowth.toFixed(2)}MB`);
  }
  
  console.log('\n✅ Load simulation complete');
}

main().catch((err) => {
  console.error('❌ Load simulation failed:', err);
  process.exit(1);
});
