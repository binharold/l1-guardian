use l1_guardian::delayed_vault::DelayedVault::{MAX_DELAY, MIN_DELAY};
use l1_guardian::errors;
use l1_guardian::interfaces::{IDelayedVaultDispatcherTrait, IDelayedVaultSafeDispatcherTrait};
use l1_guardian::mocks::mock_erc20::IMockERC20DispatcherTrait;
use starknet::SyscallResultTrait;
use crate::common::{
    AMOUNT, DELAY, GUARDIAN, NEW_GUARDIAN, OWNER, RECIPIENT, STRANGER, T0, ZERO, act_as,
    assert_reverted, request_as_owner, setup, try_deploy_vault, warp,
};

// ------------------------------------------------------------------ constructor

#[test]
fn test_constructor_validates_inputs() {
    warp(T0);
    assert_reverted(try_deploy_vault(ZERO(), GUARDIAN(), DELAY), errors::ZERO_OWNER);
    assert_reverted(
        try_deploy_vault(OWNER(), GUARDIAN(), MIN_DELAY - 1), errors::DELAY_OUT_OF_RANGE,
    );
    assert_reverted(
        try_deploy_vault(OWNER(), GUARDIAN(), MAX_DELAY + 1), errors::DELAY_OUT_OF_RANGE,
    );

    // Bounds are inclusive, and a vault may start without a guardian.
    try_deploy_vault(OWNER(), GUARDIAN(), MIN_DELAY).unwrap_syscall();
    try_deploy_vault(OWNER(), GUARDIAN(), MAX_DELAY).unwrap_syscall();
    try_deploy_vault(OWNER(), ZERO(), DELAY).unwrap_syscall();
}

#[test]
fn test_initial_state() {
    let env = setup();

    assert_eq!(env.vault.get_owner(), OWNER());
    assert_eq!(env.vault.get_guardian(), GUARDIAN());
    assert_eq!(env.vault.get_delay(), DELAY);
    assert_eq!(env.vault.get_request_count(), 0);
    assert_eq!(env.vault.get_pending_delay().ready_at, 0);
    assert_eq!(env.vault.get_pending_guardian().ready_at, 0);
    assert_eq!(env.vault.get_guardian_escape().ready_at, 0);
}

// ---------------------------------------------------------------- delay changes

#[test]
#[feature("safe_dispatcher")]
fn test_delay_change_is_itself_delayed() {
    let env = setup();
    act_as(env, OWNER());

    // A thief holding the owner key would love to shrink the delay right away.
    env.vault.propose_delay(MIN_DELAY);
    let pending = env.vault.get_pending_delay();
    assert_eq!(pending.new_delay, MIN_DELAY);
    assert_eq!(pending.ready_at, T0 + DELAY);

    assert_reverted(env.safe_vault.apply_delay(), errors::CHANGE_NOT_READY);
    warp(T0 + DELAY - 1);
    assert_reverted(env.safe_vault.apply_delay(), errors::CHANGE_NOT_READY);
    assert_eq!(env.vault.get_delay(), DELAY);

    // Only once the *old* delay has passed.
    warp(T0 + DELAY);
    env.vault.apply_delay();
    assert_eq!(env.vault.get_delay(), MIN_DELAY);
    assert_eq!(env.vault.get_pending_delay().ready_at, 0);
}

#[test]
fn test_delay_change_only_affects_new_requests() {
    let env = setup();
    let old_request = request_as_owner(env);
    env.vault.propose_delay(DELAY * 4);

    warp(T0 + DELAY);
    env.vault.apply_delay();
    let new_request = request_as_owner(env);

    assert_eq!(env.vault.get_request(old_request).executable_at, T0 + DELAY);
    assert_eq!(env.vault.get_request(new_request).executable_at, T0 + DELAY + DELAY * 4);
    env.vault.execute(old_request);
    assert_eq!(env.token.balance_of(RECIPIENT()), AMOUNT);
}

#[test]
#[feature("safe_dispatcher")]
fn test_guardian_can_cancel_delay_change() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.propose_delay(MIN_DELAY);

    act_as(env, GUARDIAN());
    env.vault.cancel_delay_change();

    warp(T0 + DELAY);
    act_as(env, OWNER());
    assert_reverted(env.safe_vault.apply_delay(), errors::NO_PENDING_CHANGE);
    assert_eq!(env.vault.get_delay(), DELAY);
}

#[test]
#[feature("safe_dispatcher")]
fn test_delay_change_validation_and_access() {
    let env = setup();

    act_as(env, OWNER());
    assert_reverted(env.safe_vault.propose_delay(MIN_DELAY - 1), errors::DELAY_OUT_OF_RANGE);
    assert_reverted(env.safe_vault.propose_delay(MAX_DELAY + 1), errors::DELAY_OUT_OF_RANGE);
    assert_reverted(env.safe_vault.apply_delay(), errors::NO_PENDING_CHANGE);
    assert_reverted(env.safe_vault.cancel_delay_change(), errors::NO_PENDING_CHANGE);

    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.propose_delay(MAX_DELAY), errors::NOT_OWNER);

    act_as(env, OWNER());
    env.vault.propose_delay(MAX_DELAY);
    act_as(env, STRANGER());
    assert_reverted(env.safe_vault.cancel_delay_change(), errors::NOT_OWNER_OR_GUARDIAN);
    warp(T0 + DELAY);
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.apply_delay(), errors::NOT_OWNER);
}

// ------------------------------------------------------------- guardian changes

#[test]
#[feature("safe_dispatcher")]
fn test_guardian_change_is_delayed() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.propose_guardian(NEW_GUARDIAN());
    assert_eq!(env.vault.get_pending_guardian().new_guardian, NEW_GUARDIAN());
    assert_eq!(env.vault.get_pending_guardian().ready_at, T0 + DELAY);

    assert_reverted(env.safe_vault.apply_guardian(), errors::CHANGE_NOT_READY);
    assert_eq!(env.vault.get_guardian(), GUARDIAN());

    warp(T0 + DELAY);
    env.vault.apply_guardian();
    assert_eq!(env.vault.get_guardian(), NEW_GUARDIAN());
    assert_eq!(env.vault.get_pending_guardian().ready_at, 0);

    // Powers moved with the role.
    let id = request_as_owner(env);
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.cancel(id), errors::NOT_OWNER_OR_GUARDIAN);
    act_as(env, NEW_GUARDIAN());
    env.vault.cancel(id);
}

#[test]
#[feature("safe_dispatcher")]
fn test_guardian_can_block_guardian_change() {
    let env = setup();

    // A thief with the owner key tries to install their own guardian...
    act_as(env, OWNER());
    env.vault.propose_guardian(STRANGER());

    // ...and the guardian stops it.
    act_as(env, GUARDIAN());
    env.vault.cancel_guardian_change();

    warp(T0 + DELAY);
    act_as(env, OWNER());
    assert_reverted(env.safe_vault.apply_guardian(), errors::NO_PENDING_CHANGE);
    assert_eq!(env.vault.get_guardian(), GUARDIAN());

    // It can keep doing so.
    env.vault.propose_guardian(STRANGER());
    act_as(env, GUARDIAN());
    env.vault.cancel_guardian_change();
    assert_eq!(env.vault.get_pending_guardian().ready_at, 0);
}

#[test]
#[feature("safe_dispatcher")]
fn test_guardian_change_access_control() {
    let env = setup();

    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.propose_guardian(GUARDIAN()), errors::NOT_OWNER);
    act_as(env, STRANGER());
    assert_reverted(env.safe_vault.propose_guardian(STRANGER()), errors::NOT_OWNER);

    act_as(env, OWNER());
    env.vault.propose_guardian(NEW_GUARDIAN());
    act_as(env, STRANGER());
    assert_reverted(env.safe_vault.cancel_guardian_change(), errors::NOT_OWNER_OR_GUARDIAN);
    warp(T0 + DELAY);
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.apply_guardian(), errors::NOT_OWNER);
}

#[test]
#[feature("safe_dispatcher")]
fn test_guardian_can_be_removed_with_its_consent() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.propose_guardian(ZERO());
    warp(T0 + DELAY);
    env.vault.apply_guardian();
    assert_eq!(env.vault.get_guardian(), ZERO());

    // With no guardian, nobody but the owner can cancel.
    let id = request_as_owner(env);
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.cancel(id), errors::NOT_OWNER_OR_GUARDIAN);
    act_as(env, ZERO());
    assert_reverted(env.safe_vault.cancel(id), errors::NOT_OWNER_OR_GUARDIAN);
}
