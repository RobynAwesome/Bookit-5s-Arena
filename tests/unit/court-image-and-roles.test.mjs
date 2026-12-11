import assert from 'node:assert/strict';
import test from 'node:test';

import {
  courtImageFallbackUrl,
  courtImageUrl,
  normalizeCourtImageFilename,
} from '../../lib/courtImage.js';
import {
  canAssumeRole,
  defaultActiveRole,
  isSuperAdmin,
  normalizeRoles,
  requireMinRole,
  requireRole,
} from '../../lib/roles.js';

test('court image helpers normalize placeholder SVGs and missing default filenames to real photos', () => {
  assert.equal(normalizeCourtImageFilename('court-1.svg'), 'court-1.jpg');
  assert.equal(normalizeCourtImageFilename('court-default.jpg'), 'court-1.jpg');
  assert.equal(courtImageUrl('court-2.svg'), '/images/courts/court-2.jpg');
  assert.equal(courtImageUrl('court-default.jpg'), '/images/courts/court-1.jpg');
  assert.equal(courtImageFallbackUrl('court-3.jpg'), '/images/courts/court-3.svg');
  assert.equal(courtImageFallbackUrl('custom-court.jpg'), '/images/courts/court-1.jpg');
});

test('multi-role normalization and guards isolate user, security_guard, manager, admin, and super admin', () => {
  assert.deepEqual(normalizeRoles('player@example.com', ['user']), ['user']);
  assert.deepEqual(normalizeRoles('mgr@example.com', ['manager']), ['manager']);
  assert.deepEqual(normalizeRoles('rkholofelo@gmail.com', ['user']), ['user', 'security_guard', 'manager', 'admin']);

  assert.equal(defaultActiveRole('company@example.com', ['user', 'admin']), 'user');
  assert.equal(canAssumeRole('company@example.com', ['user', 'admin'], 'admin'), true);
  assert.equal(canAssumeRole('company@example.com', ['user', 'admin'], 'manager'), false);

  const playerSession = { user: { email: 'player@example.com', activeRole: 'user' } };
  const managerSession = { user: { email: 'mgr@example.com', activeRole: 'manager' } };
  const adminSession = { user: { email: 'company@example.com', activeRole: 'admin' } };
  const superSession = { user: { email: 'rkholofelo@gmail.com', activeRole: 'user' } };

  assert.equal(requireRole(playerSession, 'admin'), false);
  assert.equal(requireRole(managerSession, 'admin'), false);
  assert.equal(requireRole(adminSession, 'admin'), true);
  assert.equal(requireRole(superSession, 'admin'), true);
  assert.equal(isSuperAdmin('RKHOLOFELO@GMAIL.COM'), true);
  assert.equal(requireMinRole(managerSession, 'manager'), true);
  assert.equal(requireMinRole(managerSession, 'admin'), false);
});
