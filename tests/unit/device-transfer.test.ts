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
      violationLimit: 5,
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
});

