import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
  PeerExamServer,
  __peerTestHarness,
} from '@/features/examinations/services/peerExamServer';
import { appStorage } from '@/shared/services/storage';
import { authStorageKeys } from '@/features/local-testing/localMode';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { makeLocalFixtures, makeOfflinePackFromLocalState } from '@/features/local-testing/fixtures';

import { createPeerIdentity } from '@/features/examinations/services/peerTransportCrypto';

const harness = __peerTestHarness!;

describe('Device Transfer & Reconnection PIN Flow', () => {
  let validPasskey = '';

  beforeEach(async () => {
    harness.resetRateLimits();
    harness.ensureRoutes();
    await OfflineStore.clearResults();

    // Setup proctor session and offline pack
    await appStorage.setItem(
      authStorageKeys().session,
      JSON.stringify({ id: 901, email: 'proctor1.local@tcc.test' }),
    );
    const fixtures = makeLocalFixtures(new Date(), { useCurrentTimeWindow: true });
    validPasskey = Object.keys(fixtures.passkeys)[0];
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await OfflineStore.savePack(pack);

    const identity = createPeerIdentity('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');

    // Setup an active mock peer examination session with 1 joined student on phone-1
    const initialSession: any = {
      scheduleId: 101,
      roomId: 201,
      examCode: 'ROOM1234',
      status: 'in_progress',
      openedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationMinutes: 60,
      violationLimit: 3,
      startSeq: 1,
      peerIdentityPrivateKey: identity.privateKey,
      peerIdentityPublicKey: identity.publicKey,
      violations: [],
      violationSeq: 0,
      tokenMap: {
        'old-token-phone1': 1001,
      },
      students: {
        1001: {
          registrationId: 1001,
          applicantId: 1,
          applicantCode: 'APP-2026-0001',
          fullName: 'Applicant01 Santos',
          email: 'applicant01@example.test',
          programCode: 'BSIT',
          programName: 'Bachelor of Science in Information Technology',
          avatarInitials: 'AS',
          deviceId: 'phone-1',
          token: 'old-token-phone1',
          status: 'disconnected', // Disconnected student
          approvalStatus: 'approved',
          joinedAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          violationCount: 0,
          terminationReason: null,
          answers: { q1: 'A' },
          flags: {},
          currentIndex: 0,
          navMode: 'scroll',
          deadline: null,
          submittedAt: null,
          isReady: true,
          transferGrant: null,
        },
      },
      transferredTokens: {},
    };

    harness.setSession(initialSession);
  });

  it('1. Proctor generates a 6-digit transfer grant PIN for a student', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant, 'Grant should be created');
    assert.match(grant.pin, /^\d{6}$/, 'PIN must be exactly 6 digits');
    assert.ok(new Date(grant.expiresAt).getTime() > Date.now(), 'Expiry must be in the future');

    const session = harness.getSession();
    assert.ok(session);
    assert.equal(session.students[1001].transferGrant?.pin, grant.pin);
    assert.equal(session.students[1001].transferGrant?.used, false);
    assert.equal(session.students[1001].transferGrant?.failedAttempts, 0);
  });

  it('returns the persisted unpin count and fixed three-strike limit on heartbeat and status', async () => {
    const violationRes = await harness.dispatch('POST', '/violation', {
      participation_token: 'old-token-phone1',
      local_event_id: '5e9dc95f-fd1b-4a7c-bef1-b5ac42d15c40',
      type: 'UNPINNED',
      message: 'The student unpinned the exam app.',
      device_id: 'phone-1',
    });
    assert.equal(violationRes.status, 200);
    assert.equal(violationRes.body.data.violation_count, 1);

    const heartbeat = await harness.dispatch('POST', '/heartbeat', {
      participation_token: 'old-token-phone1',
      device_id: 'phone-1',
    });
    assert.equal(heartbeat.status, 200);
    assert.equal(heartbeat.body.data.violationCount, 1);
    assert.equal(heartbeat.body.data.violationLimit, 3);

    const status = await harness.dispatch('POST', '/status', {
      participation_token: 'old-token-phone1',
    });
    assert.equal(status.status, 200);
    assert.equal(status.body.data.violationCount, 1);
    assert.equal(status.body.data.violationLimit, 3);

    const monitoringRes = await harness.dispatch('POST', '/violation', {
      participation_token: 'old-token-phone1',
      local_event_id: 'c847d7a1-7015-4d2e-90a7-30464e3140bb',
      type: 'APP_BACKGROUND',
      message: 'Monitoring only.',
      device_id: 'phone-1',
    });
    assert.equal(monitoringRes.status, 200);
    assert.equal(monitoringRes.body.data.violation_count, 1);
    assert.equal(monitoringRes.body.data.counts_as_violation, false);
  });

  it('caps LAN official unpin counts at three', async () => {
    for (let index = 0; index < 4; index += 1) {
      const response = await harness.dispatch('POST', '/violation', {
        participation_token: 'old-token-phone1',
        local_event_id: `7fb8d978-31b6-4cae-9e36-b4f1721dad4${index}`,
        type: 'UNPINNED',
        message: 'The student unpinned the exam app.',
        device_id: 'phone-1',
      });
      assert.equal(response.status, 200);
      assert.equal(response.body.data.violation_count, Math.min(index + 1, 3));
      assert.equal(response.body.data.counts_as_violation, index < 3);
      if (index === 2) {
        assert.equal(harness.getSession()?.students[1001].status, 'terminated');
        assert.equal(harness.getSession()?.students[1001].terminationReason, 'policy_violation');
        const blockedHeartbeat = await harness.dispatch('POST', '/heartbeat', {
          participation_token: 'old-token-phone1',
          device_id: 'phone-1',
        });
        assert.equal(blockedHeartbeat.status, 403);
      }
    }
  });

  it('2. New phone validates 6-digit PIN on /passkey', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    // Call /passkey with the 6-digit PIN
    const res = await harness.dispatch('POST', '/passkey', {
      reconnectPin: grant.pin,
      device_id: 'phone-2',
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.classification, 'valid');
    assert.equal(res.body.data.student.studentId, 'APP-2026-0001');
    assert.equal(res.body.data.student.fullName, 'Applicant01 Santos');
  });

  it('3. /join rebinds to new phone, issues new token, sets approval to pending, and logs DEVICE_TRANSFERRED', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    // New phone joins with 6-digit PIN
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant.pin,
      device_id: 'phone-2',
    });

    assert.equal(joinRes.status, 200);
    assert.equal(joinRes.body.success, true);
    assert.equal(joinRes.body.data.device_transferred, true);
    const newToken = joinRes.body.data.participation_token;
    assert.ok(newToken, 'New participation token must be issued');
    assert.notEqual(newToken, 'old-token-phone1', 'New token must differ from old token');

    const session = harness.getSession();
    assert.ok(session);
    const student = session.students[1001];
    assert.equal(student.deviceId, 'phone-2', 'deviceId should be rebound to phone-2');
    assert.equal(student.token, newToken, 'Student token should be updated');
    assert.equal(student.approvalStatus, 'pending', 'Approval status must be pending');
    assert.equal(student.transferGrant?.used, true, 'Grant must be marked as used');

    // Answers preserved
    assert.deepEqual(student.answers, { q1: 'A' }, 'Student answers must be preserved');

    // DEVICE_TRANSFERRED event logged in violations
    const transferEvent = session.violations.find((v: any) => v.type === 'device_transferred');
    assert.ok(transferEvent, 'DEVICE_TRANSFERRED event must be logged');
    assert.equal(transferEvent.studentId, 'APP-2026-0001');
    assert.equal(student.violationCount, 0, 'DEVICE_TRANSFERRED must not count as violation');
  });

  it('4. Single-use: used PIN cannot be reused on /passkey or /join', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    // First use on /join succeeds
    const firstJoin = await harness.dispatch('POST', '/join', {
      reconnectPin: grant.pin,
      device_id: 'phone-2',
    });
    assert.equal(firstJoin.status, 200);

    // Second use on /passkey rejected
    const reusePasskey = await harness.dispatch('POST', '/passkey', {
      reconnectPin: grant.pin,
      device_id: 'phone-3',
    });
    assert.equal(reusePasskey.status, 403);
    assert.match(reusePasskey.body.message, /already been used/i);

    // Second use on /join rejected
    const reuseJoin = await harness.dispatch('POST', '/join', {
      reconnectPin: grant.pin,
      device_id: 'phone-3',
    });
    assert.equal(reuseJoin.status, 403);
    assert.match(reuseJoin.body.message, /already been used/i);
  });

  it('5. Old token receives 403 DEVICE_TRANSFERRED on heartbeat, answers, submit, and lobby', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    // Transfer to phone-2
    await harness.dispatch('POST', '/join', {
      reconnectPin: grant.pin,
      device_id: 'phone-2',
    });

    const oldToken = 'old-token-phone1';

    // Heartbeat from old phone
    const hbRes = await harness.dispatch('POST', '/heartbeat', {
      participation_token: oldToken,
      device_id: 'phone-1',
    });
    assert.equal(hbRes.status, 403);
    assert.equal(hbRes.body.error_code, 'DEVICE_TRANSFERRED');
    assert.match(hbRes.body.message, /moved to another device/i);

    // Answers sync from old phone
    const ansRes = await harness.dispatch('POST', '/answers', {
      participation_token: oldToken,
      answers: { q1: 'B' },
      checkpoint_version: 2,
    });
    assert.equal(ansRes.status, 403);
    assert.equal(ansRes.body.error_code, 'DEVICE_TRANSFERRED');
    assert.match(ansRes.body.message, /moved to another device/i);

    // Submit from old phone
    const subRes = await harness.dispatch('POST', '/submit', {
      participation_token: oldToken,
    });
    assert.equal(subRes.status, 403);
    assert.equal(subRes.body.error_code, 'DEVICE_TRANSFERRED');
    assert.match(subRes.body.message, /moved to another device/i);

    // Lobby poll from old phone
    const lobbyRes = await harness.dispatch('GET', '/lobby', {}, {
      participation_token: oldToken,
    });
    assert.equal(lobbyRes.status, 403);
    assert.equal(lobbyRes.body.error_code, 'DEVICE_TRANSFERRED');
    assert.match(lobbyRes.body.message, /moved to another device/i);
  });

  it('6. Rate limiting: 5 wrong PIN attempts per device -> 429 lockout', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    const badDevice = 'attacker-device-1';
    for (let i = 1; i <= 4; i++) {
      const res = await harness.dispatch('POST', '/passkey', {
        reconnectPin: '999999',
        device_id: badDevice,
      });
      assert.equal(res.status, 403, `Attempt ${i} should return 403`);
    }

    // 5th attempt returns 429 PIN_LOCKOUT
    const fifthRes = await harness.dispatch('POST', '/passkey', {
      reconnectPin: '999999',
      device_id: badDevice,
    });
    assert.equal(fifthRes.status, 429);
    assert.equal(fifthRes.body.error_code, 'PIN_LOCKOUT');
    assert.match(fifthRes.body.message, /Locked out for 10 minutes/i);

    // Even with the CORRECT PIN, the locked-out device is blocked
    const blockedRes = await harness.dispatch('POST', '/passkey', {
      reconnectPin: grant.pin,
      device_id: badDevice,
    });
    assert.equal(blockedRes.status, 429);
    assert.equal(blockedRes.body.error_code, 'PIN_LOCKOUT');
  });

  it('7. Room-wide rate limit: 30 wrong PIN attempts across any devices -> 429 PIN_LOCKOUT', async () => {
    // Send 30 wrong PIN attempts using unique device IDs
    for (let i = 1; i <= 29; i++) {
      const res = await harness.dispatch('POST', '/passkey', {
        reconnectPin: '000000',
        device_id: `device-${i}`,
      });
      assert.equal(res.status, 403, `Attempt ${i} should be 403`);
    }

    // 30th attempt hits room-wide limit
    const thirtieth = await harness.dispatch('POST', '/passkey', {
      reconnectPin: '000000',
      device_id: 'device-30',
    });
    assert.equal(thirtieth.status, 429);
    assert.equal(thirtieth.body.error_code, 'PIN_LOCKOUT');
    assert.match(thirtieth.body.message, /room/i);
  });

  it('8. Fallback key "no-device" when device_id is missing or empty', async () => {
    for (let i = 1; i <= 4; i++) {
      const res = await harness.dispatch('POST', '/passkey', {
        reconnectPin: '111111',
        device_id: '',
      });
      assert.equal(res.status, 403);
    }
    const fifth = await harness.dispatch('POST', '/passkey', {
      reconnectPin: '111111',
      device_id: '   ',
    });
    assert.equal(fifth.status, 429);
    assert.equal(fifth.body.error_code, 'PIN_LOCKOUT');
  });

  it('9. Normal 8-character passkey flow is preserved and rejects second device without PIN', async () => {
    // When attempting to join an already-assigned seat with valid passkey on a second device without PIN
    const secondPhoneJoin = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-second',
    });

    assert.equal(secondPhoneJoin.status, 403);
    assert.match(secondPhoneJoin.body.message, /belongs to another device/i);
  });

  it('10. isReconnectPin accurately identifies 6-digit PINs vs 8-char keys', async () => {
    const { isReconnectPin } = await import('@/features/examinations/services/passkeyFormat');
    assert.equal(isReconnectPin('123456'), true);
    assert.equal(isReconnectPin('  987654  '), true);
    assert.equal(isReconnectPin('12345'), false, '5 digits should fail');
    assert.equal(isReconnectPin('1234567'), false, '7 digits should fail');
    assert.equal(isReconnectPin('12345A'), false, 'Alphanumeric 6-char should fail');
    assert.equal(isReconnectPin('ABCD-EFGH'), false, '8-char key should fail isReconnectPin');
  });

  it('11. /package endpoint serves questions when authenticated with 6-digit transfer PIN', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    const res = await harness.dispatch('POST', '/package', {
      reconnectPin: grant.pin,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.ok(Array.isArray(res.body.data.questions), 'Questions must be returned');
    assert.ok(res.body.data.questions.length > 0, 'Questions list must not be empty');
  });

  it('12. Rejoin after transfer: new phone rejoins with its new token and deviceId -> succeeds; old token gets 403 DEVICE_TRANSFERRED', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    const oldToken = 'old-token-phone1';

    // Transfer student to phone-2 via PIN
    const transferJoin = await harness.dispatch('POST', '/join', {
      reconnectPin: grant.pin,
      device_id: 'phone-2',
    });
    assert.equal(transferJoin.status, 200);
    const newToken = transferJoin.body.data.participation_token;
    assert.ok(newToken);
    assert.notEqual(newToken, oldToken);

    // Later: Wi-Fi drops, app reopens, or socket reconnects.
    // The new phone rejoins using participation_token + device_id, without PIN or passkey.
    const rejoinRes = await harness.dispatch('POST', '/join', {
      participation_token: newToken,
      device_id: 'phone-2',
    });
    assert.equal(rejoinRes.status, 200);
    assert.equal(rejoinRes.body.success, true);
    assert.equal(rejoinRes.body.data.registration_id, 1001);
    assert.equal(rejoinRes.body.data.participation_token, newToken);

    // The old phone with oldToken attempts /join -> rejected with 403 DEVICE_TRANSFERRED
    const oldJoin = await harness.dispatch('POST', '/join', {
      participation_token: oldToken,
      device_id: 'phone-1',
    });
    assert.equal(oldJoin.status, 403);
    assert.equal(oldJoin.body.error_code, 'DEVICE_TRANSFERRED');
    assert.match(oldJoin.body.message, /moved to another device/i);

    // The old phone attempts /heartbeat -> rejected with 403 DEVICE_TRANSFERRED
    const oldHb = await harness.dispatch('POST', '/heartbeat', {
      participation_token: oldToken,
      device_id: 'phone-1',
    });
    assert.equal(oldHb.status, 403);
    assert.equal(oldHb.body.error_code, 'DEVICE_TRANSFERRED');

    // The old phone attempts /answers -> rejected with 403 DEVICE_TRANSFERRED
    const oldAns = await harness.dispatch('POST', '/answers', {
      participation_token: oldToken,
      answers: { q1: 'B' },
      checkpoint_version: 2,
    });
    assert.equal(oldAns.status, 403);
    assert.equal(oldAns.body.error_code, 'DEVICE_TRANSFERRED');

    // The old phone attempts /submit -> rejected with 403 DEVICE_TRANSFERRED
    const oldSub = await harness.dispatch('POST', '/submit', {
      participation_token: oldToken,
    });
    assert.equal(oldSub.status, 403);
    assert.equal(oldSub.body.error_code, 'DEVICE_TRANSFERRED');
  });

  it('13. POST /package audit: rate limits, valid unused unexpired grant, no premature use mark, and clear errors', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    // (1) Rate limits on /package: 5 wrong attempts on a device -> 429 PIN_LOCKOUT
    const pkgBadDevice = 'pkg-attacker-phone';
    for (let i = 1; i <= 4; i++) {
      const res = await harness.dispatch('POST', '/package', {
        reconnectPin: '888888',
        device_id: pkgBadDevice,
      });
      assert.equal(res.status, 403);
    }
    const fifthPkg = await harness.dispatch('POST', '/package', {
      reconnectPin: '888888',
      device_id: pkgBadDevice,
    });
    assert.equal(fifthPkg.status, 429);
    assert.equal(fifthPkg.body.error_code, 'PIN_LOCKOUT');

    // (2) Works only for a valid, unused, unexpired grant & (5) Clear errors
    // Wrong PIN from clean device
    const wrongRes = await harness.dispatch('POST', '/package', {
      reconnectPin: '777777',
      device_id: 'clean-device-1',
    });
    assert.equal(wrongRes.status, 403);
    assert.equal(wrongRes.body.message, 'Invalid transfer PIN. Please check the PIN and try again.');

    // (3) Returns student's package questions and schedule
    const validPkg = await harness.dispatch('POST', '/package', {
      reconnectPin: grant.pin,
      device_id: 'phone-2',
    });
    assert.equal(validPkg.status, 200);
    assert.equal(validPkg.body.success, true);
    assert.ok(Array.isArray(validPkg.body.data.questions));
    assert.ok(validPkg.body.data.schedule);

    // (4) Does NOT mark the grant as used (only /join consumes it)
    const session = harness.getSession();
    assert.ok(session);
    assert.equal(session.students[1001].transferGrant?.used, false, 'Grant must NOT be marked used by /package');

    // Now /join consumes the grant
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant.pin,
      device_id: 'phone-2',
    });
    assert.equal(joinRes.status, 200);
    assert.equal(session.students[1001].transferGrant?.used, true, 'Grant must be marked used by /join');

    // Calling /package with the used PIN now returns 'already been used'
    const usedPkg = await harness.dispatch('POST', '/package', {
      reconnectPin: grant.pin,
      device_id: 'clean-device-2',
    });
    assert.equal(usedPkg.status, 403);
    assert.equal(usedPkg.body.message, 'This transfer PIN has already been used.');

    // Expired PIN check on /package: create an expired grant
    session.students[1001].transferGrant = {
      pin: '654321',
      expiresAt: new Date(Date.now() - 60000).toISOString(),
      used: false,
      failedAttempts: 0,
    };
    const expiredPkg = await harness.dispatch('POST', '/package', {
      reconnectPin: '654321',
      device_id: 'clean-device-3',
    });
    assert.equal(expiredPkg.status, 403);
    assert.equal(expiredPkg.body.message, 'This transfer PIN has expired. Ask the proctor for a new PIN.');
  });

  it('14. /passkey extends transfer grant expiresAt to max(current, now + 5 min), only once per grant', async () => {
    const session = harness.getSession();
    assert.ok(session);

    // Create a grant that has only 1 minute remaining
    const shortExpiry = new Date(Date.now() + 60 * 1000).toISOString();
    session.students[1001].transferGrant = {
      pin: '333444',
      expiresAt: shortExpiry,
      used: false,
      failedAttempts: 0,
      extended: false,
    };

    const beforeCall = Date.now();
    const res = await harness.dispatch('POST', '/passkey', {
      reconnectPin: '333444',
      device_id: 'phone-extend-test',
    });
    assert.equal(res.status, 200);

    const updatedGrant = session.students[1001].transferGrant!;
    assert.equal(updatedGrant.extended, true, 'Grant must be marked extended');
    const newExpiresMs = new Date(updatedGrant.expiresAt).getTime();
    // Expiry should now be around now + 5 minutes (at least 4.9 minutes in the future)
    assert.ok(
      newExpiresMs >= beforeCall + 4.9 * 60 * 1000,
      `Expected expiresAt to be extended by ~5 minutes, got ${updatedGrant.expiresAt}`,
    );

    // Second call to /passkey should NOT re-extend
    const capturedExtendedExpiry = updatedGrant.expiresAt;
    const res2 = await harness.dispatch('POST', '/passkey', {
      reconnectPin: '333444',
      device_id: 'phone-extend-test',
    });
    assert.equal(res2.status, 200);
    assert.equal(session.students[1001].transferGrant!.expiresAt, capturedExtendedExpiry, 'Must not re-extend on subsequent calls');
  });

  it('15. transferGrant.pin is never leaked in student-facing lobby, status, or ping payloads', async () => {
    const session = harness.getSession();
    assert.ok(session);

    // Issue a grant with a distinctive PIN
    const SECRET_PIN = '987654';
    session.students[1001].transferGrant = {
      pin: SECRET_PIN,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      used: false,
      failedAttempts: 0,
    };

    // 1. Check /lobby endpoint
    const lobbyRes = await harness.dispatch('GET', '/lobby', {}, {
      participation_token: 'old-token-phone1',
    });
    assert.equal(lobbyRes.status, 200);
    const lobbyJson = JSON.stringify(lobbyRes.body);
    assert.equal(lobbyJson.includes(SECRET_PIN), false, 'Lobby payload must not leak transfer PIN');
    assert.equal(/"pin":/i.test(lobbyJson), false, 'Lobby payload must not contain "pin" property');

    // 2. Check /status endpoint
    const statusRes = await harness.dispatch('POST', '/status', {
      participation_token: 'old-token-phone1',
    });
    assert.equal(statusRes.status, 200);
    const statusJson = JSON.stringify(statusRes.body);
    assert.equal(statusJson.includes(SECRET_PIN), false, 'Status payload must not leak transfer PIN');
    assert.equal(/"pin":/i.test(statusJson), false, 'Status payload must not contain "pin" property');

    // 3. Check /ping endpoint
    const pingRes = await harness.dispatch('GET', '/ping');
    assert.equal(pingRes.status, 200);
    const pingJson = JSON.stringify(pingRes.body);
    assert.equal(pingJson.includes(SECRET_PIN), false, 'Ping payload must not leak transfer PIN');
    assert.equal(/"pin":/i.test(pingJson), false, 'Ping payload must not contain "pin" property');
  });

  it('16. Phase 4: old phone cannot submit stale answers over new phone and is rejected with DEVICE_TRANSFERRED', async () => {
    const session = harness.getSession();
    assert.ok(session);

    // Initial state on phone 1: answers { q1: 'A' }
    session.students[1001].answers = { q1: 'A' };
    session.students[1001].answerRevision = 1;

    // Issue transfer grant
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.ok(grant);

    // Phone 2 joins via /join using the PIN
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant.pin,
      device_id: 'new-phone-2',
    });
    assert.equal(joinRes.status, 200);
    const newToken = joinRes.body.data?.participation_token || joinRes.body.participation_token;
    assert.ok(newToken);
    assert.notEqual(newToken, 'old-token-phone1');

    // Phone 2 submits new answers { q1: 'B', q2: 'C' }
    const answersRes = await harness.dispatch('POST', '/answers', {
      participation_token: newToken,
      answers: { q1: 'B', q2: 'C' },
      checkpoint_version: 2,
    });
    assert.equal(answersRes.status, 200);
    assert.deepEqual(session.students[1001].answers, { q1: 'B', q2: 'C' });

    // Old phone 1 attempts to submit stale answers { q1: 'A' } using old token
    const staleAnswersRes = await harness.dispatch('POST', '/answers', {
      participation_token: 'old-token-phone1',
      answers: { q1: 'A' },
      checkpoint_version: 3,
    });
    assert.equal(staleAnswersRes.status, 403);
    assert.equal(staleAnswersRes.body.error_code, 'DEVICE_TRANSFERRED');
    // Ensure student's answers in session were NOT overwritten by stale answers
    assert.deepEqual(session.students[1001].answers, { q1: 'B', q2: 'C' });

    // Old phone 1 attempts to finalize submit using old token
    const staleSubmitRes = await harness.dispatch('POST', '/submit', {
      participation_token: 'old-token-phone1',
      answers: { q1: 'A' },
    });
    assert.equal(staleSubmitRes.status, 403);
    assert.equal(staleSubmitRes.body.error_code, 'DEVICE_TRANSFERRED');

    // Old phone 1 attempts violation report using old token
    const staleViolationRes = await harness.dispatch('POST', '/violation', {
      participation_token: 'old-token-phone1',
      type: 'app_background',
      local_event_id: '12345678-1234-1234-1234-123456789abc',
    });
    assert.equal(staleViolationRes.status, 403);
    assert.equal(staleViolationRes.body.error_code, 'DEVICE_TRANSFERRED');

    // Old phone 1 checks /status
    const staleStatusRes = await harness.dispatch('POST', '/status', {
      participation_token: 'old-token-phone1',
    });
    assert.equal(staleStatusRes.status, 200);
    const statusData = staleStatusRes.body.data || staleStatusRes.body;
    assert.equal(statusData.transferred, true);
    assert.equal(statusData.myStatus, 'transferred');
  });

  it('17. Coalesced persistence: debounce delay is capped at 2000ms and first /answers after transfer forcePersists immediately', async () => {
    // Debounce window is 700ms; max time an /answers update can sit unpersisted is capped at 2000ms
    const now = Date.now();
    const delayFresh = harness.getCoalescedPersistDelay(now, now);
    assert.equal(delayFresh, 700, 'Fresh delay should match the 700ms debounce window');

    const delayMid = harness.getCoalescedPersistDelay(now - 1500, now);
    assert.equal(delayMid, 500, 'After 1500ms, remaining delay should be 500ms (2000 - 1500)');

    const delayCapped = harness.getCoalescedPersistDelay(now - 2000, now);
    assert.equal(delayCapped, 0, 'After 2000ms, delay should be 0ms (capped at 2000ms max)');

    const delayOverdue = harness.getCoalescedPersistDelay(now - 2500, now);
    assert.equal(delayOverdue, 0, 'After 2500ms, delay should remain 0ms');

    // First /answers after transfer
    const grant = await PeerExamServer.createTransferGrant(1001);
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant!.pin,
      device_id: 'phone-2',
    });
    const newToken = joinRes.body.data?.participation_token || joinRes.body.participation_token;
    const session = harness.getSession()!;
    assert.equal(session.students[1001].pendingTransferPersist, true, 'Student should have pendingTransferPersist = true right after transfer');

    // First /answers flushes immediately and clears pendingTransferPersist
    const answersRes = await harness.dispatch('POST', '/answers', {
      participation_token: newToken,
      answers: { q1: 'B' },
      checkpoint_version: 1,
    });
    assert.equal(answersRes.status, 200);
    assert.equal(session.students[1001].pendingTransferPersist, false, 'First /answers must clear pendingTransferPersist');
  });

  it('18. Restart safety: session serialization and restoration preserves transferGrant, transferredTokens, and tokenMap', async () => {
    // Perform transfer
    const grant = await PeerExamServer.createTransferGrant(1001);
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant!.pin,
      device_id: 'phone-2',
    });
    const newToken = joinRes.body.data?.participation_token || joinRes.body.participation_token;
    const activeSession = harness.getSession()!;

    // Save session to durable storage (simulating phone shutdown / restart)
    await OfflineStore.savePeerSession(activeSession);

    // Clear in-memory server state
    harness.setSession(null);

    // Restore session from storage
    const restoredSession = await OfflineStore.getPeerSession<any>();
    assert.ok(restoredSession, 'Restored session must exist');
    assert.ok(restoredSession.transferredTokens['old-token-phone1'], 'transferredTokens must be restored');
    assert.equal(restoredSession.tokenMap[newToken], 1001, 'tokenMap must be restored');
    assert.equal(restoredSession.students[1001].transferGrant?.used, true, 'transferGrant must be restored');

    // Mount restored session on server
    harness.setSession(restoredSession);

    // (a) Old token is still rejected with 403 DEVICE_TRANSFERRED
    const oldRes = await harness.dispatch('POST', '/heartbeat', {
      participation_token: 'old-token-phone1',
    });
    assert.equal(oldRes.status, 403);
    assert.equal(oldRes.body.error_code, 'DEVICE_TRANSFERRED');

    // (b) New token still works
    const newRes = await harness.dispatch('POST', '/heartbeat', {
      participation_token: newToken,
    });
    assert.equal(newRes.status, 200);
  });

  it('19. Same-phone reconnect (no transfer) produces the same violation count as before this task', async () => {
    const session = harness.getSession()!;
    session.students[1001].violationCount = 2;
    session.students[1001].status = 'disconnected';
    const violationsBefore = session.violations.length;

    // Student rejoins on original phone-1 using their valid token
    const rejoinRes = await harness.dispatch('POST', '/join', {
      participation_token: 'old-token-phone1',
      device_id: 'phone-1',
    });

    assert.equal(rejoinRes.status, 200);
    assert.equal(session.students[1001].violationCount, 2, 'violationCount must not be modified by reconnect');
    assert.equal(session.violations.length, violationsBefore, 'No unexpected violation should be added to session log');
    assert.equal(session.students[1001].deviceId, 'phone-1');
  });

  it('20. Phase 5 audit logging: transfer events are recorded in proctor audit log without incrementing student violationCount', async () => {
    const session = harness.getSession()!;
    session.students[1001].violationCount = 1;

    // 1. Grant created
    const grant = await PeerExamServer.createTransferGrant(1001);
    assert.equal(session.students[1001].violationCount, 1);
    const createEvent = session.violations.find((v) => v.type === 'transfer_grant_created');
    assert.ok(createEvent, 'transfer_grant_created event must exist');
    assert.equal(createEvent.violationCount, 1);

    // 2. Grant regenerated
    const grant2 = await PeerExamServer.createTransferGrant(1001);
    assert.equal(session.students[1001].violationCount, 1);
    const regenEvent = session.violations.find((v) => v.type === 'transfer_grant_regenerated');
    assert.ok(regenEvent, 'transfer_grant_regenerated event must exist');

    // 3. Wrong PIN attempts
    await harness.dispatch('POST', '/join', { reconnectPin: '000000', device_id: 'phone-attacker' });
    const failEvent = session.violations.find((v) => v.type === 'transfer_pin_failed');
    assert.ok(failEvent, 'transfer_pin_failed event must exist');

    // 4. Lockout
    for (let i = 0; i < 4; i++) {
      await harness.dispatch('POST', '/join', { reconnectPin: '000000', device_id: 'phone-attacker' });
    }
    const lockoutEvent = session.violations.find((v) => v.type === 'transfer_pin_lockout');
    assert.ok(lockoutEvent, 'transfer_pin_lockout event must exist');

    // 5. Transfer join
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant2!.pin,
      device_id: 'phone-2',
    });
    assert.equal(joinRes.status, 200);
    const transferEvent = session.violations.find((v) => v.type === 'device_transferred');
    assert.ok(transferEvent, 'device_transferred event must exist');
    assert.equal(session.students[1001].violationCount, 1);

    // 6. Proctor approves transfer
    await PeerExamServer.setStudentApproval(1001, 'approved');
    const approvedEvent = session.violations.find((v) => v.type === 'transfer_approved');
    assert.ok(approvedEvent, 'transfer_approved event must exist');
    assert.equal(session.students[1001].violationCount, 1);
  });

  it('21. Duplicate submission prevention: student cannot submit twice across transfer or multiple devices', async () => {
    const grant = await PeerExamServer.createTransferGrant(1001);
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant!.pin,
      device_id: 'phone-2',
    });
    const newToken = joinRes.body.data?.participation_token || joinRes.body.participation_token;

    // Phone 2 submits successfully
    const submitRes = await harness.dispatch('POST', '/submit', {
      participation_token: newToken,
      idempotency_key: 'submit-attempt-phone2-12345',
      answers: { q1: 'A' },
    });
    assert.equal(submitRes.status, 200);
    const session = harness.getSession()!;
    assert.ok(session.students[1001].submittedAt);
    assert.equal(session.students[1001].submissionConfirmed, true);

    // Old phone 1 cannot submit
    const oldSubmitRes = await harness.dispatch('POST', '/submit', {
      participation_token: 'old-token-phone1',
      idempotency_key: 'submit-attempt-phone1-12345',
      answers: { q1: 'B' },
    });
    assert.equal(oldSubmitRes.status, 403);
    assert.equal(oldSubmitRes.body.error_code, 'DEVICE_TRANSFERRED');

    // Cannot create a transfer grant for an already submitted student
    await assert.rejects(
      async () => {
        await PeerExamServer.createTransferGrant(1001);
      },
      /already submitted/i,
    );

    // Check OfflineStore results contains only 1 entry for this applicant
    const results = await OfflineStore.getResults();
    const studentResults = results.filter((r) => r.applicant_code === 'APP-2026-0001');
    assert.equal(studentResults.length, 1, 'Only one result row must exist in durable storage');
  });

  it('22. POST /join token rejoin requires device_id matching tokenStudent and prioritizes transferredTokens', async () => {
    // 1. Missing device_id with a valid token -> 403 DEVICE_MISMATCH
    const missingDevRes = await harness.dispatch('POST', '/join', {
      participation_token: 'old-token-phone1',
    });
    assert.equal(missingDevRes.status, 403);
    assert.equal(missingDevRes.body.error_code, 'DEVICE_MISMATCH');

    // 2. Mismatched device_id -> 403 DEVICE_MISMATCH
    const wrongDevRes = await harness.dispatch('POST', '/join', {
      participation_token: 'old-token-phone1',
      device_id: 'phone-impostor',
    });
    assert.equal(wrongDevRes.status, 403);
    assert.equal(wrongDevRes.body.error_code, 'DEVICE_MISMATCH');

    // 3. Matching device_id -> succeeds
    const matchDevRes = await harness.dispatch('POST', '/join', {
      participation_token: 'old-token-phone1',
      device_id: 'phone-1',
    });
    assert.equal(matchDevRes.status, 200);

    // 4. transferredTokens check takes precedence over token lookup
    const grant = await PeerExamServer.createTransferGrant(1001);
    await harness.dispatch('POST', '/join', {
      reconnectPin: grant!.pin,
      device_id: 'phone-2',
    });

    // Old token now rejected with DEVICE_TRANSFERRED even if phone-1 provides its matching device_id
    const transferredRes = await harness.dispatch('POST', '/join', {
      participation_token: 'old-token-phone1',
      device_id: 'phone-1',
    });
    assert.equal(transferredRes.status, 403);
    assert.equal(transferredRes.body.error_code, 'DEVICE_TRANSFERRED');
  });

  it('23. Event log classification: audit events excluded from violationsDetected and failed PIN events capped at 50', async () => {
    const session = harness.getSession()!;

    // Generate grant
    await PeerExamServer.createTransferGrant(1001);

    // Record a real security violation
    await harness.dispatch('POST', '/violation', {
      participation_token: 'old-token-phone1',
      local_event_id: '01234567-89ab-cdef-0123-456789abcdef',
      type: 'UNPINNED',
      device_id: 'phone-1',
      message: 'The examinee unpinned the app during the examination.',
    });

    // Check violations in session
    const auditEvent = session.violations.find((v) => v.type === 'transfer_grant_created');
    const secEvent = session.violations.find((v) => v.type === 'UNPINNED');
    assert.equal(auditEvent?.kind, 'audit');
    assert.equal(secEvent?.kind, 'violation');

    // Snapshot excludes audit events
    const snapshot = await PeerExamServer.snapshot();
    assert.ok(snapshot);
    assert.equal(snapshot.violationsDetected, 1, 'Only genuine security violations count toward violationsDetected');
    assert.equal(snapshot.recentViolations?.length, 1);
    assert.equal(snapshot.recentViolations?.[0].type, 'UNPINNED');

    // Test failure capping: record 60 wrong PIN failures
    for (let i = 0; i < 60; i++) {
      await harness.dispatch('POST', '/passkey', {
        passkey: '999999',
        device_id: `spam-dev-${i}`,
      });
    }

    const failedEvents = session.violations.filter((v) => v.type === 'transfer_pin_failed');
    assert.ok(failedEvents.length <= 50, `transfer_pin_failed events must be capped at 50, got ${failedEvents.length}`);

    // Confirm no violation contains raw PIN
    for (const v of session.violations) {
      assert.doesNotMatch(v.message || '', /999999/);
    }
  });

  it('24. PIN lockout: room-wide limit triggers lockout and proctor clearTransferPinLockout resets it', async () => {
    // 30 failed PIN attempts trigger room-wide lockout
    for (let i = 0; i < 30; i++) {
      await harness.dispatch('POST', '/passkey', {
        passkey: '888888',
        device_id: `room-client-${i}`,
      });
    }

    assert.equal(harness.isTransferPinLocked(), true, 'Room must be locked out after 30 attempts');
    const snapshotLocked = await PeerExamServer.snapshot();
    assert.equal(snapshotLocked?.transferPinLocked, true, 'Snapshot must reflect transferPinLocked: true');

    // Next PIN attempt returns 429 PIN_LOCKOUT
    const lockedRes = await harness.dispatch('POST', '/passkey', {
      passkey: '888888',
      device_id: 'any-new-device',
    });
    assert.equal(lockedRes.status, 429);
    assert.equal(lockedRes.body.error_code, 'PIN_LOCKOUT');

    // Proctor clears lockout
    const clearedSnapshot = await PeerExamServer.clearTransferPinLockout();
    assert.equal(clearedSnapshot?.transferPinLocked, false, 'Cleared snapshot must have transferPinLocked: false');
    assert.equal(harness.isTransferPinLocked(), false, 'Harness must report unlocked');

    // Subsequent PIN attempt is now processed (not 429)
    const unlockRes = await harness.dispatch('POST', '/passkey', {
      passkey: '888888',
      device_id: 'any-new-device',
    });
    assert.equal(unlockRes.status, 403, 'Must process PIN and return 403 rather than 429');
  });

  it('25. Same-phone reconnect via Wi-Fi overlay PIN (/allow-reconnect & /reconnect)', async () => {
    // Proctor allows reconnect for student 1001
    const allowRes = await harness.dispatch('POST', '/allow-reconnect', {
      registration_id: 1001,
    });
    assert.equal(allowRes.status, 200);
    const reconnectPin = allowRes.body.data?.reconnect_code || allowRes.body.reconnect_code;
    assert.match(reconnectPin, /^\d{6}$/);

    const session = harness.getSession()!;
    session.students[1001].status = 'disconnected';

    // Student phone-1 reconnects with overlay PIN
    const reconnectRes = await harness.dispatch('POST', '/reconnect', {
      participation_token: 'old-token-phone1',
      reconnect_code: reconnectPin,
    });
    assert.equal(reconnectRes.status, 200);
    assert.equal(session.students[1001].status, 'taking_exam');
    assert.equal(session.students[1001].reconnectCode, null, 'Reconnect PIN must be cleared');

    // PIN cannot be reused
    const reuseRes = await harness.dispatch('POST', '/reconnect', {
      participation_token: 'old-token-phone1',
      reconnect_code: reconnectPin,
    });
    assert.equal(reuseRes.status, 403);
  });

  it('26. Second phone with normal 8-character passkey is rejected with device mismatch (403)', async () => {
    // Phone-2 attempts to validate passkey for student 1001 who is already joined on phone-1
    const passkeyRes = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      applicant_code: 'APP-2026-0001',
      device_id: 'phone-2',
    });
    assert.equal(passkeyRes.status, 403);
    assert.match(passkeyRes.body.message || '', /another device/i);

    // Phone-2 attempts to join directly with normal passkey
    const joinRes = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      applicant_code: 'APP-2026-0001',
      student_id: 'APP-2026-0001',
      device_id: 'phone-2',
    });
    assert.equal(joinRes.status, 403);
    assert.match(joinRes.body.message || '', /another device/i);
  });

  it('27. Proctor ends examination -> 1 result row per student in proctor results, offline store, and sync payload', async () => {
    // Student transfers to phone-2 and submits
    const grant = await PeerExamServer.createTransferGrant(1001);
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: grant!.pin,
      device_id: 'phone-2',
    });
    const newToken = joinRes.body.data?.participation_token || joinRes.body.participation_token;

    await harness.dispatch('POST', '/submit', {
      participation_token: newToken,
      idempotency_key: 'final-submit-student-1001',
      answers: { q1: 'A' },
    });

    // Proctor ends the exam
    const endSnapshot = await PeerExamServer.endExam();
    assert.equal(endSnapshot.status, 'ended');

    // Verify exactly 1 result row in OfflineStore
    const results = await OfflineStore.getResults();
    const student1Results = results.filter((r) => r.applicant_code === 'APP-2026-0001');
    assert.equal(student1Results.length, 1, 'Exactly one result row in OfflineStore');
    assert.equal(student1Results[0].examination_schedule_id, 101);
    assert.equal(student1Results[0].submitted_at !== null, true);
    assert.equal(student1Results[0].synced, false, 'Result must be queued as unsynced');

    const unsyncedResults = results.filter((r) => !r.synced && r.examination_schedule_id === 101);
    assert.equal(unsyncedResults.length, 1, 'Exactly one result row pending sync in OfflineStore');
  });

  it('28. Proctor issues reconnect PIN via allowReconnect ("Issue new reconnect PIN"): PIN is valid on Phone B for passkey, package, and join', async () => {
    // Proctor issues reconnect PIN (as shown in Screenshot 1)
    const result = await PeerExamServer.allowReconnect(1001);
    assert.ok(result);
    const pin = result.reconnectCode;
    assert.match(pin, /^\d{6}$/);

    // Phone B validates the 6-digit PIN on /passkey
    const passkeyRes = await harness.dispatch('POST', '/passkey', {
      passkey: pin,
      device_id: 'phone-b',
    });
    assert.equal(passkeyRes.status, 200);
    assert.equal(passkeyRes.body.data?.classification, 'valid');
    assert.equal(passkeyRes.body.data?.student?.studentId, 'APP-2026-0001');

    // Phone B downloads package via /package using the PIN
    const pkgRes = await harness.dispatch('POST', '/package', {
      reconnectPin: pin,
      device_id: 'phone-b',
    });
    assert.equal(pkgRes.status, 200);

    // Phone B joins via /join using the PIN
    const joinRes = await harness.dispatch('POST', '/join', {
      reconnectPin: pin,
      device_id: 'phone-b',
    });
    assert.equal(joinRes.status, 200);
    const newToken = joinRes.body.data?.participation_token || joinRes.body.participation_token;
    assert.ok(newToken);
    assert.notEqual(newToken, 'old-token-phone1');

    // PIN is consumed and cannot be reused
    const reuseRes = await harness.dispatch('POST', '/passkey', {
      passkey: pin,
      device_id: 'phone-c',
    });
    assert.equal(reuseRes.status, 403);
    assert.match(reuseRes.body.message || '', /already been used/i);
  });

  it('29. Proctor declines student admission: student status is declined, token evicted, endpoints return 403 ADMISSION_DECLINED', async () => {
    const session = harness.getSession();
    assert.ok(session);
    // Add student 1002 in waiting status with pending approval
    session.students[1002] = {
      registrationId: 1002,
      applicantId: 2,
      applicantCode: 'APP-2026-0002',
      fullName: 'Applicant02 Santos',
      email: 'applicant02@example.test',
      programCode: 'BSIT',
      programName: 'Bachelor of Science in Information Technology',
      avatarInitials: 'AS',
      deviceId: 'device-1002',
      token: 'token-student-1002',
      status: 'waiting',
      approvalStatus: 'pending',
      joinedAt: new Date().toISOString(),
      startedAt: null,
      lastActivityAt: new Date().toISOString(),
      violationCount: 0,
      terminationReason: null,
      answers: {},
      order: [],
      flags: {},
      currentIndex: 0,
      navMode: 'scroll',
      deadline: null,
      submittedAt: null,
      score: null,
      reconnectCode: null,
      reconnectCodeExpiresAt: null,
      isReady: true,
      packageHash: null,
      downloadPercent: 100,
      hashVerified: true,
      moduleReady: true,
      startPhase: 'waiting',
      transferGrant: null,
    };
    session.tokenMap['token-student-1002'] = 1002;
    harness.setSession(session);

    // Initial snapshot: student 1002 is waiting
    let snap = await PeerExamServer.snapshot();
    let stu = snap?.students.find((s) => s.id === '1002');
    assert.equal(stu?.status, 'waiting');
    assert.equal(stu?.approvalStatus, 'pending');
    assert.equal(snap?.waitingCount, 1);

    // Proctor declines the student
    await PeerExamServer.setStudentApproval(1002, 'declined');

    // Snapshot check: student status is 'declined', not counted in waiting
    snap = await PeerExamServer.snapshot();
    stu = snap?.students.find((s) => s.id === '1002');
    assert.equal(stu?.status, 'declined');
    assert.equal(stu?.approvalStatus, 'declined');
    assert.equal(snap?.waitingCount, 0);

    // Endpoints must reject this declined student token with 403
    const hbRes = await harness.dispatch('POST', '/heartbeat', {
      participation_token: 'token-student-1002',
      device_id: 'device-1002',
    });
    assert.equal(hbRes.status, 403);
    assert.match(hbRes.body.message || '', /declined|removed/i);

    const questionsRes = await harness.dispatch('GET', '/questions', {}, {
      participation_token: 'token-student-1002',
    });
    assert.equal(questionsRes.status, 403);

    const answersRes = await harness.dispatch('POST', '/answers', {
      participation_token: 'token-student-1002',
      answers: { 'q-1': 'A' },
    });
    assert.equal(answersRes.status, 403);

    const submitRes = await harness.dispatch('POST', '/submit', {
      participation_token: 'token-student-1002',
      answers: { 'q-1': 'A' },
    });
    assert.equal(submitRes.status, 403);
  });

  it('30. A student already in the lobby still gets the duplicate examination-key message', async () => {
    const session = harness.getSession();
    assert.ok(session);
    session.status = 'lobby_open';
    const student = session.students[1001];
    student.status = 'waiting';
    student.approvalStatus = 'pending';
    student.deviceId = 'phone-1';
    student.lastActivityAt = new Date().toISOString();

    const response = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.data.classification, 'already_in_lobby');
    assert.match(response.body.data.message, /already inside the lobby/i);
  });

  it('31. A declined LAN admission can validate and rejoin with a new token while the old token stays invalid', async () => {
    let session = harness.getSession();
    assert.ok(session);
    session.status = 'lobby_open';
    await PeerExamServer.setStudentApproval(1001, 'declined');
    const oldToken = session.students[1001].token;

    // Persist the declined row and remount it to simulate the app/server being
    // closed and reopened while the examination lobby remains open.
    await OfflineStore.savePeerSession(session);
    harness.setSession(null);
    const restoredSession = await OfflineStore.getPeerSession<any>();
    assert.ok(restoredSession);
    const activeSession = restoredSession;
    session = activeSession;
    harness.setSession(activeSession);
    assert.equal(activeSession.status, 'lobby_open');
    assert.equal(activeSession.students[1001].deviceId, 'phone-1');

    const passkeyRes = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(passkeyRes.status, 200);
    assert.equal(passkeyRes.body.data.classification, 'valid');

    const otherDevicePasskey = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-2',
    });
    assert.equal(otherDevicePasskey.status, 403);
    const otherDevicePackage = await harness.dispatch('POST', '/package', {
      passkey: validPasskey,
      device_id: 'phone-2',
    });
    assert.equal(otherDevicePackage.status, 403);
    const unidentifiedPackage = await harness.dispatch('POST', '/package', {
      passkey: validPasskey,
    });
    assert.equal(unidentifiedPackage.status, 403);

    // The package is requested before /join in the student flow. It must be
    // available again on the same device after a decline.
    const retryPackage = await harness.dispatch('POST', '/package', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(retryPackage.status, 200);
    assert.ok(Array.isArray(retryPackage.body.data.questions));

    let notifications = 0;
    const unsubscribe = PeerExamServer.subscribe(() => {
      notifications += 1;
    });
    const joinRes = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    unsubscribe();
    assert.equal(joinRes.status, 200);
    const newToken = joinRes.body.data.participation_token;
    assert.ok(newToken);
    assert.notEqual(newToken, oldToken);

    const student = activeSession.students[1001];
    assert.equal(student.approvalStatus, 'pending');
    assert.equal(student.status, 'waiting');
    assert.equal(student.declinedAt, null);
    assert.equal(activeSession.tokenMap[oldToken], undefined);
    assert.equal(activeSession.removedStudents?.[oldToken]?.registrationId, 1001);
    assert.equal(activeSession.tokenMap[newToken], 1001);

    const oldHeartbeat = await harness.dispatch('POST', '/heartbeat', {
      participation_token: oldToken,
      device_id: 'phone-1',
    });
    assert.equal(oldHeartbeat.status, 403);

    const newHeartbeat = await harness.dispatch('POST', '/heartbeat', {
      participation_token: newToken,
      device_id: 'phone-1',
    });
    assert.equal(newHeartbeat.status, 200);
    assert.equal(newHeartbeat.body.data.approvalStatus, 'pending');

    const snapshot = await PeerExamServer.snapshot();
    assert.equal(snapshot?.students.filter((row) => row.id === '1001' && row.approvalStatus === 'pending').length, 1);
    assert.equal(snapshot?.waitingCount, 1);
    assert.ok(notifications > 0, 'The new pending request notifies proctor listeners');
    const persisted = await OfflineStore.getPeerSession<any>();
    assert.equal(persisted?.students?.[1001]?.token, newToken);
    assert.equal(persisted?.students?.[1001]?.approvalStatus, 'pending');
  });

  it('31a. A declined row without a saved device ID fails closed with a clear message', async () => {
    const session = harness.getSession();
    assert.ok(session);
    session.status = 'lobby_open';
    delete session.students[1001].deviceId;
    await PeerExamServer.setStudentApproval(1001, 'declined');

    const passkeyRes = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(passkeyRes.status, 403);
    assert.match(passkeyRes.body.message, /original device could not be verified/i);

    const packageRes = await harness.dispatch('POST', '/package', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(packageRes.status, 403);
    const joinRes = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(joinRes.status, 403);
    assert.equal(session.students[1001].approvalStatus, 'declined');
  });

  it('31b. A declined student can make a fresh request after the proctor closes and reopens the same schedule', async () => {
    const declinedSession = harness.getSession();
    assert.ok(declinedSession);
    declinedSession.status = 'lobby_open';
    await PeerExamServer.setStudentApproval(1001, 'declined');
    assert.equal(declinedSession.students[1001].approvalStatus, 'declined');

    // This is the same close operation used by the proctor UI. It clears the
    // old roster and persisted peer session, rather than ending the schedule.
    await PeerExamServer.closeLobby();
    assert.equal(harness.getSession(), null);
    assert.equal(await OfflineStore.getPeerSession<any>(), null);

    // Model the fresh lobby created by PeerExamServer.start for the same
    // schedule and room. A new lobby intentionally has no old admission row.
    const reopenedSession: any = {
      ...declinedSession,
      examCode: 'ROOM5678',
      status: 'lobby_open' as const,
      openedAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      startSeq: 0,
      students: {},
      tokenMap: {},
      removedStudents: {},
      violations: [],
      violationSeq: 0,
    };
    harness.setSession(reopenedSession);
    assert.equal(reopenedSession.scheduleId, declinedSession.scheduleId);
    assert.equal(reopenedSession.roomId, declinedSession.roomId);

    const passkeyRes = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(passkeyRes.status, 200);
    assert.equal(passkeyRes.body.data.classification, 'valid');

    const joinRes = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(joinRes.status, 200);
    const newStudent = reopenedSession.students[1001];
    assert.equal(newStudent.approvalStatus, 'pending');
    assert.equal(newStudent.deviceId, 'phone-1');

    const accepted = await PeerExamServer.setStudentApproval(1001, 'approved');
    assert.equal(accepted?.students.find((student) => student.id === '1001')?.approvalStatus, 'approved');
  });

  it('32. A proctor can approve a retried admission and the student can enter', async () => {
    const session = harness.getSession();
    assert.ok(session);
    session.status = 'lobby_open';
    await PeerExamServer.setStudentApproval(1001, 'declined');

    const joinRes = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(joinRes.status, 200);
    const token = joinRes.body.data.participation_token;

    await PeerExamServer.setStudentApproval(1001, 'approved');
    const ack = await harness.dispatch('POST', '/ack-start', {
      participation_token: token,
      phase: 'entered',
    });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.data.phase, 'entered');
    assert.equal(session.students[1001].status, 'taking_exam');
    assert.equal(session.students[1001].approvalStatus, 'approved');
  });

  it('33. A student can retry after three declines and then be approved', async () => {
    const session = harness.getSession();
    assert.ok(session);
    session.status = 'lobby_open';
    await PeerExamServer.setStudentApproval(1001, 'declined');

    const firstRetry = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(firstRetry.status, 200);
    const firstRetryToken = firstRetry.body.data.participation_token;

    await PeerExamServer.setStudentApproval(1001, 'declined');
    const secondRetryPasskey = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(secondRetryPasskey.status, 200);

    const secondRetry = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(secondRetry.status, 200);
    const secondRetryToken = secondRetry.body.data.participation_token;
    assert.notEqual(secondRetryToken, firstRetryToken);
    assert.equal(session.students[1001].approvalStatus, 'pending');
    assert.equal(session.students[1001].status, 'waiting');
    assert.equal(session.tokenMap[firstRetryToken], undefined);
    assert.ok(session.removedStudents?.[firstRetryToken]);

    await PeerExamServer.setStudentApproval(1001, 'declined');
    const thirdRetry = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(thirdRetry.status, 200);
    const thirdRetryToken = thirdRetry.body.data.participation_token;
    assert.notEqual(thirdRetryToken, secondRetryToken);
    await PeerExamServer.setStudentApproval(1001, 'approved');

    const approvedHeartbeat = await harness.dispatch('POST', '/heartbeat', {
      participation_token: thirdRetryToken,
      device_id: 'phone-1',
    });
    assert.equal(approvedHeartbeat.status, 200);
    assert.equal(approvedHeartbeat.body.data.approvalStatus, 'approved');
    const snapshot = await PeerExamServer.snapshot();
    assert.equal(snapshot?.students.filter((row) => row.id === '1001').length, 1);
  });

  it('34. Reopened admission does not unblock terminated, submitted, or late-admission students', async () => {
    const session = harness.getSession();
    assert.ok(session);

    session.status = 'lobby_open';
    const terminated = session.students[1001];
    terminated.approvalStatus = 'declined';
    terminated.status = 'terminated';
    terminated.declinedAt = new Date().toISOString();
    const terminatedJoin = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(terminatedJoin.status, 403);
    assert.equal(terminated.status, 'terminated');
    assert.notEqual(terminated.approvalStatus, 'pending');

    terminated.status = 'finished';
    terminated.approvalStatus = 'pending';
    terminated.submittedAt = new Date().toISOString();
    const submittedPasskey = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(submittedPasskey.status, 200);
    assert.equal(submittedPasskey.body.data.classification, 'already_completed');
    const submittedPackage = await harness.dispatch('POST', '/package', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(submittedPackage.status, 403);
    const submittedJoin = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(submittedJoin.status, 403);
    assert.equal(terminated.status, 'finished');

    // A different student using the same physical phone is keyed by their own
    // registration and must not inherit the previous student's completion.
    const pack = await OfflineStore.getPack();
    const secondRegistration = pack?.registrations.find((registration) => Number(registration.id) === 1002);
    assert.ok(secondRegistration?.exam_passkey);
    const borrowedPhonePasskey = await harness.dispatch('POST', '/passkey', {
      passkey: secondRegistration.exam_passkey,
      device_id: 'phone-1',
    });
    assert.equal(borrowedPhonePasskey.status, 200);
    assert.equal(borrowedPhonePasskey.body.data.classification, 'valid');
    const borrowedPhonePackage = await harness.dispatch('POST', '/package', {
      passkey: secondRegistration.exam_passkey,
      device_id: 'phone-1',
    });
    assert.equal(borrowedPhonePackage.status, 200);
    const borrowedPhoneJoin = await harness.dispatch('POST', '/join', {
      passkey: secondRegistration.exam_passkey,
      device_id: 'phone-1',
    });
    assert.equal(borrowedPhoneJoin.status, 200);
    assert.equal(session.students[1002].approvalStatus, 'pending');

    terminated.submittedAt = null;
    terminated.status = 'declined';
    terminated.approvalStatus = 'declined';
    terminated.submissionConfirmed = false;
    terminated.declinedAt = new Date().toISOString();
    session.status = 'in_progress';
    const latePasskey = await harness.dispatch('POST', '/passkey', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(latePasskey.status, 409);
    assert.match(latePasskey.body.message, /late admission is not allowed/i);
    const lateJoin = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(lateJoin.status, 409);
    assert.equal(terminated.approvalStatus, 'declined');

    session.status = 'ended';
    const closedLobbyJoin = await harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    assert.equal(closedLobbyJoin.status, 409);
    assert.match(closedLobbyJoin.body.message, /already ended/i);
  });

  it('35. Concurrent joins after decline produce only one pending request', async () => {
    const session = harness.getSession();
    assert.ok(session);
    session.status = 'lobby_open';
    await PeerExamServer.setStudentApproval(1001, 'declined');

    const request = () => harness.dispatch('POST', '/join', {
      passkey: validPasskey,
      device_id: 'phone-1',
    });
    const [first, second] = await Promise.all([request(), request()]);
    assert.equal([first.status, second.status].filter((status) => status === 200).length, 1);
    assert.equal([first.status, second.status].filter((status) => status === 409).length, 1);

    const snapshot = await PeerExamServer.snapshot();
    const pendingRows = snapshot?.students.filter((row) => row.id === '1001' && row.approvalStatus === 'pending') ?? [];
    assert.equal(pendingRows.length, 1);
    assert.equal(session.students[1001].approvalStatus, 'pending');
  });

  it('26. Submit with final_reason = policy_violation records terminationReason on proctor server', async () => {
    const submitRes = await harness.dispatch('POST', '/submit', {
      participation_token: 'old-token-phone1',
      idempotency_key: 'sub_policy_violation_0001',
      answers: { '1': 'A' },
      final_reason: 'policy_violation',
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.body.data.submitted, true);

    const snap = await PeerExamServer.snapshot();
    const stu = snap?.students.find((s) => s.id === '1001');
    assert.equal(stu?.status, 'finished');
    assert.equal(stu?.terminationReason, 'policy_violation');
  });
});
