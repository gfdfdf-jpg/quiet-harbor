/** Browser-side dashboard script fragment (finding policy section of a profile card). */
export const UI_DASHBOARD_CLIENT_PROFILE_FINDING_POLICY = `function profileFindingInputId(profileName, field) {
  return profileInputId(profileName, 'finding-' + field);
}
function findingPolicyActions() {
  return currentProfilesPayload && Array.isArray(currentProfilesPayload.finding_policy_actions)
    ? currentProfilesPayload.finding_policy_actions
    : [];
}
function findingPolicyPresets() {
  return currentProfilesPayload && currentProfilesPayload.finding_policy_presets
    ? currentProfilesPayload.finding_policy_presets
    : {};
}
function findingPolicyFieldLabel(key) {
  const translationKeys = {
    critical: 'profileFindingCritical',
    high: 'profileFindingHigh',
    medium: 'profileFindingMedium',
    low: 'profileFindingLow',
    residual_risk: 'profileFindingResidualRisk'
  };
  return t(translationKeys[key] || key);
}
function findingPolicyActionLabel(action) {
  const translationKeys = {
    fix_now: 'profileFindingActionFixNow',
    create_follow_up: 'profileFindingActionCreateFollowUp',
    ignore: 'profileFindingActionIgnore'
  };
  return t(translationKeys[action] || action);
}
function findingPolicyPresetLabel(presetId) {
  const translationKeys = {
    soft: 'profileFindingPresetSoft',
    balanced: 'profileFindingPresetBalanced',
    strict: 'profileFindingPresetStrict',
    custom: 'profileFindingPresetCustom'
  };
  return t(translationKeys[presetId] || presetId);
}
function renderFindingActionSelect(profileName, key, value, disabled, locked) {
  const options = findingPolicyActions();
  const values = options.includes(value) ? options : [value, ...options];
  return '<select id="' + safe(profileFindingInputId(profileName, key)) + '" data-profile-finding-action="' + safe(key) + '"'
    + (disabled || locked ? ' disabled' : '') + ' aria-label="' + safe(findingPolicyFieldLabel(key)) + '">'
    + values.map(action => '<option value="' + safe(action) + '"' + (action === value ? ' selected' : '') + '>' + safe(findingPolicyActionLabel(action)) + '</option>').join('')
    + '</select>';
}
function renderFindingPolicySection(profile, disabled) {
  const policy = profile.review_finding_policy || {};
  const findings = policy.findings || {};
  const presets = findingPolicyPresets();
  const presetIds = [...Object.keys(presets), 'custom'];
  const profiles = currentProfilesPayload && Array.isArray(currentProfilesPayload.profiles)
    ? currentProfilesPayload.profiles
    : [];
  const copySources = profiles.filter(candidate => candidate.name !== profile.name);
  return '<fieldset class="profile-finding-policy"><legend>' + safe(t('profileFindingDispositionTitle')) + '</legend>'
    + '<p class="empty profile-finding-policy-help">' + safe(t('profileFindingDispositionHelp')) + ' ' + safe(t('profileFindingActionIgnoreHelp')) + '</p>'
    + '<label><input type="checkbox" id="' + safe(profileFindingInputId(profile.name, 'fix_all_on_blocking')) + '"'
    + (policy.fix_all_on_blocking !== false ? ' checked' : '') + (disabled ? ' disabled' : '') + '> ' + safe(t('profileFindingFixTogether')) + '</label>'
    + '<label><input type="checkbox" id="' + safe(profileFindingInputId(profile.name, 'try_follow_up_delta')) + '"'
    + (policy.try_follow_up_delta !== false ? ' checked' : '') + (disabled ? ' disabled' : '') + '> ' + safe(t('profileFindingTryDelta')) + '</label>'
    + '<p class="empty profile-finding-policy-help">' + safe(t('profileFindingTryDeltaHelp')) + '</p>'
    + '<div class="profile-finding-policy-toolbar">'
    + '<label><span>' + safe(t('profileFindingPolicyPreset')) + '</span><select id="' + safe(profileFindingInputId(profile.name, 'preset')) + '"' + (disabled ? ' disabled' : '') + '>'
    + presetIds.map(presetId => '<option value="' + safe(presetId) + '"' + (presetId === policy.policy_id ? ' selected' : '') + '>' + safe(findingPolicyPresetLabel(presetId)) + '</option>').join('')
    + '</select></label>'
    + '<label><span>' + safe(t('profileCopyFrom')) + '</span><select id="' + safe(profileFindingInputId(profile.name, 'copy-from')) + '"' + (disabled || copySources.length === 0 ? ' disabled' : '') + '>'
    + copySources.map(candidate => '<option value="' + safe(candidate.name) + '">' + safe(candidate.name) + '</option>').join('')
    + '</select></label>'
    + '<button type="button" data-profile-policy-action="copy" data-profile-name="' + safe(profile.name) + '"' + (disabled || copySources.length === 0 ? ' disabled' : '') + '>' + safe(t('profileFindingCopyPolicy')) + '</button>'
    + '<button type="button" data-profile-policy-action="reset" data-profile-name="' + safe(profile.name) + '"' + (disabled ? ' disabled' : '') + '>' + safe(t('profileFindingResetPolicy')) + '</button>'
    + '</div>'
    + '<div class="profile-finding-policy-grid">'
    + '<label class="profile-finding-critical"><span>' + safe(findingPolicyFieldLabel('critical')) + '</span>' + renderFindingActionSelect(profile.name, 'critical', findings.critical || 'fix_now', disabled, true) + '</label>'
    + '<label><span>' + safe(findingPolicyFieldLabel('high')) + '</span>' + renderFindingActionSelect(profile.name, 'high', findings.high || '', disabled, false) + '</label>'
    + '<label><span>' + safe(findingPolicyFieldLabel('medium')) + '</span>' + renderFindingActionSelect(profile.name, 'medium', findings.medium || '', disabled, false) + '</label>'
    + '<label><span>' + safe(findingPolicyFieldLabel('low')) + '</span>' + renderFindingActionSelect(profile.name, 'low', findings.low || '', disabled, false) + '</label>'
    + '<label><span>' + safe(findingPolicyFieldLabel('residual_risk')) + '</span>' + renderFindingActionSelect(profile.name, 'residual_risk', policy.residual_risk || '', disabled, false) + '</label>'
    + '</div>'
    + '<div class="profile-card-footer"><button type="button" data-profile-policy-action="apply" data-profile-name="' + safe(profile.name) + '"' + (disabled ? ' disabled' : '') + '>' + safe(t('apply')) + '</button></div>'
    + '</fieldset>';
}
function readFindingPolicyForm(profileName) {
  const preset = document.getElementById(profileFindingInputId(profileName, 'preset'));
  const presetValue = preset ? preset.value : 'custom';
  const payload = {
    operation: 'policy',
    profile_name: profileName,
    policy_preset: presetValue
  };
  const together = document.getElementById(profileFindingInputId(profileName, 'fix_all_on_blocking'));
  const tryDelta = document.getElementById(profileFindingInputId(profileName, 'try_follow_up_delta'));
  const actions = { fix_all_on_blocking: together.checked, try_follow_up_delta: tryDelta.checked };
  if (presetValue === 'custom') {
    for (const key of ['critical', 'high', 'medium', 'low', 'residual_risk']) {
      const input = document.getElementById(profileFindingInputId(profileName, key));
      actions[key] = input ? input.value : '';
    }
  }
  payload.policy_actions = actions;
  return payload;
}
function setFindingPolicyInputs(profileName, policy) {
  const findings = policy && policy.findings ? policy.findings : {};
  const values = {
    critical: findings.critical,
    high: findings.high,
    medium: findings.medium,
    low: findings.low,
    residual_risk: policy ? policy.residual_risk : ''
  };
  for (const [key, value] of Object.entries(values)) {
    const input = document.getElementById(profileFindingInputId(profileName, key));
    if (input && value) input.value = value;
  }
}
function attachProfileFindingPolicyHandlers() {
  const preset = profilesNode.querySelectorAll('.profile-finding-policy select[id$="-finding-preset"]')[0];
  if (preset) {
    preset.addEventListener('change', () => {
      const card = preset.closest('[data-profile-name]');
      const profileName = card ? card.dataset.profileName || '' : '';
      const policy = findingPolicyPresets()[preset.value];
      if (policy) setFindingPolicyInputs(profileName, policy);
    });
  }
  for (const select of profilesNode.querySelectorAll('.profile-finding-policy select[data-profile-finding-action]')) {
    if (select.dataset.profileFindingAction === 'critical') continue;
    select.addEventListener('change', () => {
      const card = select.closest('[data-profile-name]');
      const profileName = card ? card.dataset.profileName || '' : '';
      const presetInput = document.getElementById(profileFindingInputId(profileName, 'preset'));
      if (presetInput) presetInput.value = 'custom';
    });
  }
  for (const button of profilesNode.querySelectorAll('button[data-profile-policy-action]')) {
    button.addEventListener('click', () => {
      const profileName = button.dataset.profileName || '';
      const action = button.dataset.profilePolicyAction;
      if (action === 'copy') {
        const copyInput = document.getElementById(profileFindingInputId(profileName, 'copy-from'));
        submitProfileAction({
          operation: 'policy',
          profile_name: profileName,
          policy_copy_from: copyInput ? copyInput.value : ''
        });
        return;
      }
      if (action === 'reset') {
        submitProfileAction({ operation: 'policy', profile_name: profileName, policy_reset: true });
        return;
      }
      submitProfileAction(readFindingPolicyForm(profileName));
    });
  }
}
`;
