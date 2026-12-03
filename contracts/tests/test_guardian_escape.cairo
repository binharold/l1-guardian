use l1_guardian::delayed_vault::DelayedVault::{MAX_DELAY, MIN_ESCAPE_PERIOD};
use l1_guardian::errors;
use l1_guardian::interfaces::{IDelayedVaultDispatcherTrait, IDelayedVaultSafeDispatcherTrait};
use l1_guardian::types::RequestStatus;
use crate::common::{
    DELAY, GUARDIAN, NEW_GUARDIAN, OWNER, STRANGER, T0, ZERO, act_as, assert_reverted,
    request_as_owner, setup, setup_with_delay, warp,
};

#[test]
fn test_escape_period_is_never_shorter_than_seven_days_or_the_delay() {
    let short = setup();
    assert_eq!(short.vault.get_escape_period(), MIN_ESCAPE_PERIOD);

    let long = setup_with_delay(MAX_DELAY);
    assert_eq!(long.vault.get_escape_period(), MAX_DELAY);

    act_as(long, OWNER());
    long.vault.trigger_guardian_escape(NEW_GUARDIAN());
    assert_eq!(long.vault.get_guardian_escape().ready_at, T0 + MAX_DELAY);
}

#[test]
#[feature("safe_dispatcher")]
fn test_owner_escapes_a_guardian_that_blocks_its_replacement() {
    let env = setup();

    // The guardian has gone rogue: it vetoes the normal replacement.
    act_as(env, OWNER());
    env.vault.propose_guardian(NEW_GUARDIAN());
    act_as(env, GUARDIAN());
    env.vault.cancel_guardian_change();

    // The owner pulls the escape hatch.
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(NEW_GUARDIAN());
    let escape = env.vault.get_guardian_escape();
    assert_eq!(escape.new_guardian, NEW_GUARDIAN());
    assert_eq!(escape.ready_at, T0 + MIN_ESCAPE_PERIOD);

    // The guardian has no way to stop it.
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.cancel_guardian_escape(), errors::NOT_OWNER);
    assert_reverted(env.safe_vault.cancel_guardian_change(), errors::NO_PENDING_CHANGE);
    assert_reverted(env.safe_vault.trigger_guardian_escape(GUARDIAN()), errors::NOT_OWNER);
    assert_reverted(env.safe_vault.escape_guardian(), errors::NOT_OWNER);

    // Not a second early.
    act_as(env, OWNER());
    warp(T0 + MIN_ESCAPE_PERIOD - 1);
    assert_reverted(env.safe_vault.escape_guardian(), errors::ESCAPE_NOT_READY);

    warp(T0 + MIN_ESCAPE_PERIOD);
    env.vault.escape_guardian();
    assert_eq!(env.vault.get_guardian(), NEW_GUARDIAN());
    assert_eq!(env.vault.get_guardian_escape().ready_at, 0);

    // The old guardian lost its powers; the new one has them.
    let id = request_as_owner(env);
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.cancel(id), errors::NOT_OWNER_OR_GUARDIAN);
    act_as(env, NEW_GUARDIAN());
    env.vault.cancel(id);
    assert_eq!(env.vault.get_request(id).status, RequestStatus::Cancelled);
}

#[test]
#[feature("safe_dispatcher")]
fn test_escape_can_remove_the_guardian() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(ZERO());

    warp(T0 + MIN_ESCAPE_PERIOD);
    env.vault.escape_guardian();
    assert_eq!(env.vault.get_guardian(), ZERO());

    let id = request_as_owner(env);
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.cancel(id), errors::NOT_OWNER_OR_GUARDIAN);
}

#[test]
fn test_guardian_keeps_its_cancel_power_during_an_escape() {
    // An escape in progress must not disarm the guardian early: if the owner key was stolen
    // and the thief triggered the escape, the guardian still stops every transfer meanwhile.
    let env = setup();
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(ZERO());

    let id = request_as_owner(env);
    act_as(env, GUARDIAN());
    env.vault.cancel(id);

    assert_eq!(env.vault.get_request(id).status, RequestStatus::Cancelled);
}

#[test]
#[feature("safe_dispatcher")]
fn test_owner_can_cancel_an_escape() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(ZERO());
    env.vault.cancel_guardian_escape();
    assert_eq!(env.vault.get_guardian_escape().ready_at, 0);

    warp(T0 + MIN_ESCAPE_PERIOD);
    assert_reverted(env.safe_vault.escape_guardian(), errors::NO_PENDING_ESCAPE);
    assert_eq!(env.vault.get_guardian(), GUARDIAN());
}

#[test]
#[feature("safe_dispatcher")]
fn test_escape_access_control_and_preconditions() {
    let env = setup();

    act_as(env, STRANGER());
    assert_reverted(env.safe_vault.trigger_guardian_escape(STRANGER()), errors::NOT_OWNER);

    act_as(env, OWNER());
    assert_reverted(env.safe_vault.escape_guardian(), errors::NO_PENDING_ESCAPE);
    assert_reverted(env.safe_vault.cancel_guardian_escape(), errors::NO_PENDING_ESCAPE);

    env.vault.trigger_guardian_escape(NEW_GUARDIAN());
    act_as(env, STRANGER());
    assert_reverted(env.safe_vault.cancel_guardian_escape(), errors::NOT_OWNER);
}

#[test]
fn test_retriggering_restarts_the_full_period() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(NEW_GUARDIAN());

    warp(T0 + 1000);
    env.vault.trigger_guardian_escape(STRANGER());

    let escape = env.vault.get_guardian_escape();
    assert_eq!(escape.new_guardian, STRANGER());
    assert_eq!(escape.ready_at, T0 + 1000 + MIN_ESCAPE_PERIOD);
}

#[test]
#[feature("safe_dispatcher")]
fn test_escape_discards_a_pending_guardian_change() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(NEW_GUARDIAN());

    // A normal change proposed late in the escape window...
    warp(T0 + MIN_ESCAPE_PERIOD - 10);
    env.vault.propose_guardian(STRANGER());

    // ...is wiped out when the escape completes, so it cannot resurrect later.
    warp(T0 + MIN_ESCAPE_PERIOD);
    env.vault.escape_guardian();
    assert_eq!(env.vault.get_pending_guardian().ready_at, 0);

    warp(T0 + MIN_ESCAPE_PERIOD + DELAY);
    assert_reverted(env.safe_vault.apply_guardian(), errors::NO_PENDING_CHANGE);
    assert_eq!(env.vault.get_guardian(), NEW_GUARDIAN());
}

#[test]
#[feature("safe_dispatcher")]
fn test_apply_guardian_discards_a_pending_escape() {
    let env = setup();
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(ZERO());

    // A normal guardian change completes before the escape window ends...
    env.vault.propose_guardian(NEW_GUARDIAN());
    warp(T0 + DELAY);
    env.vault.apply_guardian();
    assert_eq!(env.vault.get_guardian(), NEW_GUARDIAN());
    assert_eq!(env.vault.get_guardian_escape().ready_at, 0);

    // ...so the old escape cannot resurrect later and wipe out the new guardian.
    warp(T0 + MIN_ESCAPE_PERIOD);
    assert_reverted(env.safe_vault.escape_guardian(), errors::NO_PENDING_ESCAPE);
    assert_eq!(env.vault.get_guardian(), NEW_GUARDIAN());
}
