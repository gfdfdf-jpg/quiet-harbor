import { UI_DASHBOARD_CLIENT_PROFILE_FINDING_POLICY } from './dashboard-client-profile-finding-policy';
import { UI_DASHBOARD_CLIENT_REVIEW_CATALOG } from './dashboard-client-review-catalog';

/** Browser-side dashboard script fragment (profiles). */
export const UI_DASHBOARD_CLIENT_PROFILES = UI_DASHBOARD_CLIENT_REVIEW_CATALOG + UI_DASHBOARD_CLIENT_PROFILE_FINDING_POLICY + `let currentProfileTabName = '';
function profilePolicyValue(profile, reviewType) {
  const policy = profile && profile.review_policy && Object.prototype.hasOwnProperty.call(profile.review_policy, reviewType)
    ? profile.review_policy[reviewType]
    : 'auto';
  if (policy === true || policy === 'required') return 'required';
  if (policy === false || policy === 'disabled') return 'disabled';
  return 'auto';
}
function profilePolicyFromSubmitValue(value) {
  if (value === 'required') return true;
  if (value === 'disabled') return false;
  return 'auto';
}
function profilePolicyClass(value) {
  if (value === 'required') return 'profile-policy-required';
  if (value === 'disabled') return 'profile-policy-disabled';
  return 'profile-policy-auto';
}
function profileInputId(profileName, field) {
  return 'profile-' + String(profileName || 'new').replace(/[^a-z0-9_-]/gi, '-') + '-' + field;
}
function profileReviewInputId(profileName, reviewType) {
  return profileInputId(profileName, 'review-' + reviewType);
}
function profileDeltaReviewInputId(profileName, reviewType) {
  return profileInputId(profileName, 'delta-review-' + reviewType);
}
function profileFollowUpInputId(profileName, field) {
  return profileInputId(profileName, 'follow-up-' + field);
}
function renderProfileResult(result) {
  currentProfileActionResult = result;
  if (!profilesStatusNode) return;
  profilesStatusNode.innerHTML = renderSettingResultMarkup({
    setting_id: 'profiles',
    label: result && result.profile_name ? result.profile_name : t('profilesTab'),
    key: result && result.operation ? result.operation : 'profiles',
    status: result && result.status ? result.status : 'error',
    current_value: result ? result.current_active_profile : null,
    proposed_value: result ? result.proposed_active_profile : null,
    changed_keys: result && result.changed_keys ? result.changed_keys : [],
    command: result && result.command ? result.command : '',
    audit_path: result && result.audit_path ? result.audit_path : null,
    error: result && result.error ? result.error : null
  });
}
function renderProfilePolicySelect(profileName, reviewType, value, disabled) {
  const disabledAttr = disabled ? ' disabled' : '';
  const options = [
    ['required', t('profilePolicyRequired')],
    ['auto', t('profilePolicyAuto')],
    ['disabled', t('profilePolicyDisabled')]
  ];
  return '<select id="' + safe(profileReviewInputId(profileName, reviewType)) + '"' + disabledAttr + '>'
    + options.map(([optionValue, label]) => '<option value="' + safe(optionValue) + '"' + (optionValue === value ? ' selected' : '') + '>' + safe(label) + '</option>').join('')
    + '</select>';
}
function renderProfilePolicyGrid(profile, disabled) {
  const reviewTypes = currentProfilesPayload && Array.isArray(currentProfilesPayload.review_types)
    ? currentProfilesPayload.review_types
    : [];
  if (reviewTypes.length === 0) {
    return '<p class="empty">' + safe(t('availableReviewTypes')) + ': -</p>';
  }
  return '<div class="profile-policy-grid">'
    + reviewTypes.map(reviewType => {
      const policyValue = profilePolicyValue(profile, reviewType.id);
      return '<label class="' + profilePolicyClass(policyValue) + '"><span>' + safe(reviewType.label || reviewType.id) + '</span>'
        + renderProfilePolicySelect(profile.name, reviewType.id, policyValue, disabled)
        + '</label>';
    }).join('')
    + '</div>';
}
function renderProfileDeltaReviewSection(profile, disabled) {
  const reviewTypes = currentProfilesPayload && Array.isArray(currentProfilesPayload.review_types)
    ? currentProfilesPayload.review_types
    : [];
  const summary = profile && profile.review_remediation_mode_policy
    ? profile.review_remediation_mode_policy
    : { configured: false, legacy_full_only: true, delta_eligible_review_types: [], diagnostics: [] };
  const eligibleReviewTypes = new Set(Array.isArray(summary.delta_eligible_review_types)
    ? summary.delta_eligible_review_types
    : []);
  const source = summary.configured && !summary.legacy_full_only
    ? 'explicit_profile_config'
    : 'legacy_full_only';
  const effectiveMode = eligibleReviewTypes.size > 0 ? 'FULL/DELTA' : 'FULL';
  const diagnostics = Array.isArray(summary.diagnostics) ? summary.diagnostics : [];
  const disabledAttr = disabled ? ' disabled' : '';
  return '<fieldset class="profile-delta-review"><legend>DELTA · ' + safe(t('reviews')) + '</legend>'
    + '<p class="empty profile-delta-review-help"><strong>FULL:</strong> ' + safe(t('profilePolicyRequired'))
    + ' · <strong>DELTA:</strong> ' + safe(t('profilePolicyAuto')) + '</p>'
    + '<p class="empty"><strong>' + safe(t('profileTaskDecompositionSource')) + ':</strong> <code>' + safe(source) + '</code>'
    + ' · <strong>' + safe(t('currentValueColumn')) + ':</strong> <code>' + safe(effectiveMode) + '</code></p>'
    + (reviewTypes.length === 0
      ? '<p class="empty">' + safe(t('availableReviewTypes')) + ': -</p>'
      : '<div class="profile-delta-review-grid">'
        + reviewTypes.map(reviewType => '<label class="' + (eligibleReviewTypes.has(reviewType.id) ? 'profile-delta-enabled' : 'profile-delta-disabled') + '">'
          + '<input id="' + safe(profileDeltaReviewInputId(profile.name, reviewType.id)) + '" type="checkbox"'
          + (eligibleReviewTypes.has(reviewType.id) ? ' checked' : '') + disabledAttr + '>'
          + '<span>' + safe(reviewType.label || reviewType.id) + '</span></label>').join('')
        + '</div>')
    + (diagnostics.length > 0
      ? '<details class="profile-delta-review-diagnostics"><summary>' + safe(t('runtimeDiagnosticsTitle')) + '</summary><ul>'
        + diagnostics.map(diagnostic => '<li>' + safe(diagnostic) + '</li>').join('') + '</ul></details>'
      : '')
    + '</fieldset>';
}
function followUpTaskProfileModeLabel(mode) {
  if (mode === 'by_severity') return 'LOW → free / fast · MEDIUM → fast / balanced';
  const translationKeys = {
    one_level_lighter: 'profileFollowUpTaskProfileOneLevelLighter',
    inherit_parent: 'profileFollowUpTaskProfileInheritParent',
    fixed_profile: 'profileFollowUpTaskProfileFixed'
  };
  return t(translationKeys[mode] || mode);
}
function followUpTaskProfileSourceLabel(source) {
  if (source === 'safe_inherit_parent') return followUpTaskProfileModeLabel('inherit_parent');
  return followUpTaskProfileModeLabel(source);
}
function renderFollowUpTaskProfileSection(profile, disabled) {
  const policy = profile.review_follow_up_policy || {};
  const taskProfile = policy.task_profile || { mode: 'one_level_lighter', fixed_profile: null };
  const mode = taskProfile.mode || 'one_level_lighter';
  const profiles = currentProfilesPayload && Array.isArray(currentProfilesPayload.profiles)
    ? currentProfilesPayload.profiles
    : [];
  const fixedProfile = taskProfile.fixed_profile || profile.name;
  const assignment = profile.review_follow_up_task_profile_assignment || {};
  const effectiveProfile = assignment.profile || profile.name;
  const assignmentSource = assignment.source || mode;
  const disabledAttr = disabled ? ' disabled' : '';
  const fixedDisabledAttr = disabled || mode !== 'fixed_profile' ? ' disabled' : '';
  return '<fieldset class="profile-follow-up-task-profile"><legend>' + safe(t('profileFollowUpTaskProfileTitle')) + '</legend>'
    + '<p class="empty profile-follow-up-task-profile-help">' + safe(t('profileFollowUpTaskProfileHelp')) + '</p>'
    + '<div class="profile-fields">'
    + '<label><span>' + safe(t('profileFollowUpTaskProfileMode')) + '</span><select id="' + safe(profileFollowUpInputId(profile.name, 'mode')) + '"' + disabledAttr + '>'
    + ['one_level_lighter', 'inherit_parent', 'by_severity', 'fixed_profile'].map(option => '<option value="' + safe(option) + '"' + (option === mode ? ' selected' : '') + '>' + safe(followUpTaskProfileModeLabel(option)) + '</option>').join('')
    + '</select></label>'
    + '<label><span>' + safe(t('profileFollowUpTaskProfileFixedProfile')) + '</span><select id="' + safe(profileFollowUpInputId(profile.name, 'fixed-profile')) + '"' + fixedDisabledAttr + '>'
    + profiles.map(candidate => '<option value="' + safe(candidate.name) + '"' + (candidate.name === fixedProfile ? ' selected' : '') + '>' + safe(candidate.name) + '</option>').join('')
    + '</select></label>'
    + '</div>'
    + '<p class="empty profile-follow-up-task-profile-effective"><strong>' + safe(t('currentValueColumn')) + ':</strong> <code>' + safe(effectiveProfile) + '</code> (' + safe(followUpTaskProfileSourceLabel(assignmentSource)) + ')</p>'
    + '</fieldset>';
}
function renderAddProfileForm(payload, disabled) {
  const profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
  const activeProfile = payload.active_profile || (profiles[0] && profiles[0].name) || '';
  const disabledAttr = disabled ? ' disabled' : '';
  return '<section class="profile-add-row">'
    + '<label><span>' + safe(t('profileName')) + '</span><input id="profile-new-name" type="text" placeholder="custom-profile"' + disabledAttr + '></label>'
    + '<label><span>' + safe(t('profileCopyFrom')) + '</span><select id="profile-new-copy-from"' + disabledAttr + '>'
    + profiles.map(profile => '<option value="' + safe(profile.name) + '"' + (profile.name === activeProfile ? ' selected' : '') + '>' + safe(profile.name) + '</option>').join('')
    + '</select></label>'
    + '<label><span>' + safe(t('descriptionColumn')) + '</span><input id="profile-new-description" type="text"' + disabledAttr + '></label>'
    + '<label><span>' + safe(t('profileDepth')) + '</span><select id="profile-new-depth"' + disabledAttr + '><option value="1">1</option><option value="2" selected>2</option><option value="3">3</option></select></label>'
    + '<label><span>' + safe(t('profileTaskDecomposition')) + '</span><input id="profile-new-task-decomposition" type="checkbox"' + disabledAttr + '></label>'
    + '<button type="button" data-profile-action="create"' + (disabled ? ' disabled' : '') + '>' + safe(t('addProfile')) + '</button>'
    + '</section>';
}
function orderedProfiles(profiles) {
  const list = Array.isArray(profiles) ? profiles : [];
  return [
    ...list.filter(profile => profile.source === 'user'),
    ...list.filter(profile => profile.source === 'built_in')
  ];
}
function resolveProfileTabName(payload, profiles) {
  const ordered = orderedProfiles(profiles);
  if (ordered.some(profile => profile.name === currentProfileTabName)) {
    return currentProfileTabName;
  }
  const activeProfile = payload && payload.active_profile ? payload.active_profile : '';
  if (ordered.some(profile => profile.name === activeProfile)) {
    currentProfileTabName = activeProfile;
    return currentProfileTabName;
  }
  currentProfileTabName = ordered.length > 0 ? ordered[0].name : '';
  return currentProfileTabName;
}
function renderProfileTabButton(profile, selected) {
  const sourceLabel = profile.source === 'built_in' ? t('profileSourceBuiltIn') : t('profileSourceUser');
  const badges = '<span class="profile-tab-badges">'
    + badge(sourceLabel, 'profile-source', profile.source === 'built_in' ? 'profile-source-built-in' : 'profile-source-user')
    + (profile.active ? badge(t('active'), 'profile-active', 'profile-active') : '')
    + '</span>';
  return '<button type="button" class="profile-tab-button' + (selected ? ' active' : '') + '" role="tab" aria-selected="' + (selected ? 'true' : 'false') + '" data-profile-tab="' + safe(profile.name) + '">'
    + '<span class="profile-tab-name">' + safe(profile.name) + '</span>'
    + badges
    + '</button>';
}
function renderProfileTabGroup(title, profiles, selectedName, emptyText) {
  return '<section class="profile-tab-group"><h3>' + safe(title) + '</h3>'
    + (profiles.length > 0
      ? '<div class="profile-tab-list" role="tablist" aria-label="' + safe(title) + '">'
        + profiles.map(profile => renderProfileTabButton(profile, profile.name === selectedName)).join('')
        + '</div>'
      : '<p class="empty">' + safe(emptyText) + '</p>')
    + '</section>';
}
function renderProfileTabs(profiles, selectedName) {
  const list = Array.isArray(profiles) ? profiles : [];
  const userProfiles = list.filter(profile => profile.source === 'user');
  const builtInProfiles = list.filter(profile => profile.source === 'built_in');
  return '<section class="profile-tab-groups">'
    + renderProfileTabGroup(t('profileUserProfiles'), userProfiles, selectedName, t('profileNoUserProfiles'))
    + renderProfileTabGroup(t('profileBuiltInProfiles'), builtInProfiles, selectedName, t('profileNoBuiltInProfiles'))
    + '</section>';
}
function renderProfileCard(profile, disabled) {
  const disabledAttr = disabled ? ' disabled' : '';
  const deleteDisabledAttr = disabled || profile.protected ? ' disabled' : '';
  const resetDisabledAttr = disabled || !profile.protected ? ' disabled' : '';
  const sourceLabel = profile.source === 'built_in' ? t('profileSourceBuiltIn') : t('profileSourceUser');
  return '<article class="profile-card" data-profile-name="' + safe(profile.name) + '">'
    + '<div class="profile-card-head"><div><h3>' + safe(profile.name) + '</h3><div class="profile-card-meta">'
    + badge(sourceLabel, 'profile-source', profile.source === 'built_in' ? 'profile-source-built-in' : 'profile-source-user')
    + (profile.active ? badge(t('active'), 'profile-active', 'profile-active') : '')
    + '</div></div><div class="profile-card-actions">'
    + '<button type="button" data-profile-action="select" data-profile-name="' + safe(profile.name) + '"' + (disabled || profile.active ? ' disabled' : '') + '>' + safe(t('profileSetActive')) + '</button>'
    + '<button type="button" data-profile-action="reset" data-profile-name="' + safe(profile.name) + '"' + resetDisabledAttr + '>' + safe(t('profileReset')) + '</button>'
    + '<button type="button" data-profile-action="delete" data-profile-name="' + safe(profile.name) + '"' + deleteDisabledAttr + '>' + safe(t('profileDelete')) + '</button>'
    + '</div></div>'
    + '<div class="profile-fields">'
    + '<label><span>' + safe(t('descriptionColumn')) + '</span><input id="' + safe(profileInputId(profile.name, 'description')) + '" type="text" value="' + safe(profile.description) + '"' + disabledAttr + '></label>'
    + '<label><span>' + safe(t('profileDepth')) + '</span><select id="' + safe(profileInputId(profile.name, 'depth')) + '"' + disabledAttr + '>'
    + [1, 2, 3].map(depth => '<option value="' + depth + '"' + (Number(profile.depth) === depth ? ' selected' : '') + '>' + depth + '</option>').join('')
    + '</select></label>'
    + '<label><span>' + safe(t('profileTaskDecomposition')) + '</span><input id="' + safe(profileInputId(profile.name, 'task-decomposition')) + '" type="checkbox"' + (profile.task_decomposition && profile.task_decomposition.enabled ? ' checked' : '') + disabledAttr + '></label>'
    + '</div>'
    + '<p class="empty"><strong>' + safe(t('profileTaskDecompositionSource')) + ':</strong> <code>' + safe(profile.task_decomposition ? profile.task_decomposition.provenance : 'unavailable') + '</code></p>'
    + renderFindingPolicySection(profile, disabled)
    + renderFollowUpTaskProfileSection(profile, disabled)
    + renderProfileDeltaReviewSection(profile, disabled)
    + renderProfilePolicyGrid(profile, disabled)
    + '<div class="profile-card-footer"><button type="button" data-profile-action="save" data-profile-name="' + safe(profile.name) + '"' + (disabled ? ' disabled' : '') + '>' + safe(disabled ? t('saveDisabled') : t('save')) + '</button></div>'
    + '</article>';
}
function readProfileForm(profileName) {
  const description = document.getElementById(profileInputId(profileName, 'description'));
  const depth = document.getElementById(profileInputId(profileName, 'depth'));
  const taskDecomposition = document.getElementById(profileInputId(profileName, 'task-decomposition'));
  const reviewTypes = currentProfilesPayload && Array.isArray(currentProfilesPayload.review_types)
    ? currentProfilesPayload.review_types
    : [];
  const reviewPolicy = {};
  const deltaEligibleReviewTypes = [];
  for (const reviewType of reviewTypes) {
    const input = document.getElementById(profileReviewInputId(profileName, reviewType.id));
    reviewPolicy[reviewType.id] = profilePolicyFromSubmitValue(input ? input.value : 'auto');
    const deltaInput = document.getElementById(profileDeltaReviewInputId(profileName, reviewType.id));
    if (deltaInput && deltaInput.checked) deltaEligibleReviewTypes.push(reviewType.id);
  }
  const followUpModeInput = document.getElementById(profileFollowUpInputId(profileName, 'mode'));
  const fixedProfileInput = document.getElementById(profileFollowUpInputId(profileName, 'fixed-profile'));
  const followUpMode = followUpModeInput ? followUpModeInput.value : 'one_level_lighter';
  const currentProfile = currentProfilesPayload && Array.isArray(currentProfilesPayload.profiles)
    ? currentProfilesPayload.profiles.find(profile => profile.name === profileName)
    : null;
  const materializationMode = currentProfile && currentProfile.review_follow_up_policy
    ? currentProfile.review_follow_up_policy.materialization_mode
    : 'per_finding';
  const payload = {
    profile_name: profileName,
    description: description ? description.value : '',
    depth: depth ? depth.value : '2',
    task_decomposition: { enabled: Boolean(taskDecomposition && taskDecomposition.checked) },
    review_policy: reviewPolicy,
    review_follow_up_policy: {
      schema_version: 1,
      materialization_mode: materializationMode,
      task_profile: {
        mode: followUpMode,
        fixed_profile: followUpMode === 'fixed_profile' && fixedProfileInput ? fixedProfileInput.value : null
      }
    }
  };
  const remediationSummary = currentProfile && currentProfile.review_remediation_mode_policy;
  if (remediationSummary && (!remediationSummary.legacy_full_only || deltaEligibleReviewTypes.length > 0)) {
    payload.review_remediation_mode_policy = {
      delta_eligible_review_types: deltaEligibleReviewTypes
    };
  }
  return payload;
}
async function submitProfileAction(payload) {
  const previewResponse = await fetch('/api/profiles', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-garda-action-token': actionToken },
    body: JSON.stringify({ ...payload, mode: 'preview' })
  });
  const preview = await previewResponse.json();
  renderProfileResult(preview);
  if (!preview || preview.status !== 'previewed' || !/^[a-f0-9]{64}$/u.test(String(preview.preview_sha256 || ''))) {
    return;
  }
  const confirmation = profileConfirmationPrompt();
  if (confirmation === null) return;
  const executeResponse = await fetch('/api/profiles', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-garda-action-token': actionToken },
    body: JSON.stringify({
      ...payload,
      mode: 'execute',
      confirmation,
      preview_sha256: preview.preview_sha256
    })
  });
  const result = await executeResponse.json();
  renderProfileResult(result);
  if (result && result.status === 'executed') {
    if (payload && payload.operation === 'delete') {
      if (currentProfileTabName === result.profile_name) {
        currentProfileTabName = '';
      }
    } else if (result.profile_name) {
      currentProfileTabName = result.profile_name;
    }
    await refreshProfilesPayload();
  }
}
function profileConfirmationPrompt() {
  return window.prompt(t('typeToApplySetting') + ' "APPLY PROFILE CHANGE" ' + t('typeToApplySettingTail'));
}
function attachProfileActionHandlers() {
  for (const button of profilesNode.querySelectorAll('button[data-profile-action]')) {
    button.addEventListener('click', () => {
      const action = button.dataset.profileAction;
      let payload = { operation: action };
      if (action === 'create') {
        const nameInput = document.getElementById('profile-new-name');
        const copyInput = document.getElementById('profile-new-copy-from');
        const descriptionInput = document.getElementById('profile-new-description');
        const depthInput = document.getElementById('profile-new-depth');
        const taskDecompositionInput = document.getElementById('profile-new-task-decomposition');
        payload = {
          operation: 'create',
          profile_name: nameInput ? nameInput.value : '',
          copy_from: copyInput ? copyInput.value : '',
          description: descriptionInput ? descriptionInput.value : '',
          depth: depthInput ? depthInput.value : '2',
          task_decomposition: { enabled: Boolean(taskDecompositionInput && taskDecompositionInput.checked) }
        };
      } else if (action === 'save') {
        payload = { operation: 'save', ...readProfileForm(button.dataset.profileName || '') };
      } else {
        payload = { operation: action, profile_name: button.dataset.profileName || '' };
      }
      submitProfileAction(payload);
    });
  }
}
function attachProfileTabHandlers() {
  for (const button of profilesNode.querySelectorAll('button[data-profile-tab]')) {
    button.addEventListener('click', async () => {
      currentProfileTabName = button.dataset.profileTab || '';
      if (currentProfilesPayload) {
        try {
          currentProfilesPayload.review_catalog = await loadReviewCatalogPayload(currentProfileTabName);
        } catch (error) {
          renderReviewCatalogResult({ status: 'error', error: error && error.message ? error.message : String(error) });
        }
        renderProfiles(currentProfilesPayload);
      }
    });
  }
}
function attachProfilePolicyVisualHandlers() {
  for (const select of profilesNode.querySelectorAll('.profile-policy-grid select')) {
    select.addEventListener('change', () => {
      const label = select.closest('label');
      if (!label) return;
      label.classList.remove('profile-policy-required', 'profile-policy-auto', 'profile-policy-disabled');
      label.classList.add(profilePolicyClass(select.value));
    });
  }
}
function attachProfileFollowUpTaskProfileHandlers() {
  if (!profilesNode || typeof profilesNode.querySelector !== 'function') return;
  const modeSelect = profilesNode.querySelector('.profile-follow-up-task-profile select[id$="-follow-up-mode"]');
  if (!modeSelect) return;
  modeSelect.addEventListener('change', () => {
    const card = modeSelect.closest('[data-profile-name]');
    const profileName = card ? card.dataset.profileName || '' : '';
    const fixedSelect = document.getElementById(profileFollowUpInputId(profileName, 'fixed-profile'));
    if (fixedSelect) fixedSelect.disabled = modeSelect.value !== 'fixed_profile';
  });
}
function renderProfiles(payload) {
  currentProfilesPayload = payload;
  setPanelConfigPath(profilesConfigPathNode, payload && payload.config_path ? payload.config_path : '');
  const unavailable = payload && payload.unavailable ? payload.unavailable : [];
  if (unavailable.length > 0) {
    profilesNode.innerHTML = '<div class="blocker-alert"><strong>' + safe(t('workflowWarningTitle')) + ':</strong> ' + safe(unavailable.map(item => item.reason).join(' ')) + '</div>';
    return;
  }
  const disabled = !payload.enabled;
  const disabledNotice = disabled
    ? '<p class="empty">' + safe(t('profileEditsDisabled')) + ' <code>garda ui --actions</code> ' + safe(t('settingEditsDisabledTail')) + '</p>'
    : '';
  const profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
  const selectedName = resolveProfileTabName(payload, profiles);
  const selectedProfile = profiles.find(profile => profile.name === selectedName) || null;
  profilesNode.innerHTML = disabledNotice
    + renderAddProfileForm(payload, disabled)
    + renderProfileTabs(profiles, selectedName)
    + '<section class="profile-selected-panel" role="tabpanel">'
    + (selectedProfile ? renderProfileCard(selectedProfile, disabled) : '<p class="empty">' + safe(t('profileNoBuiltInProfiles')) + '</p>')
    + '</section>'
    + renderReviewCatalogSection(payload.review_catalog, disabled);
  attachProfileTabHandlers();
  attachProfilePolicyVisualHandlers();
  attachProfileFollowUpTaskProfileHandlers();
  attachProfileFindingPolicyHandlers();
  attachProfileActionHandlers();
  attachReviewCatalogActionHandlers();
}
async function refreshProfilesPayload() {
  const response = await fetch('/api/profiles');
  const payload = await response.json();
  if (currentProfileTabName) {
    payload.review_catalog = await loadReviewCatalogPayload(currentProfileTabName);
  }
  renderProfiles(payload);
}
`;
