use l1_guardian::delayed_vault::DelayedVault::MIN_ESCAPE_PERIOD;
use l1_guardian::errors;
use l1_guardian::interfaces::{IDelayedVaultDispatcherTrait, IDelayedVaultSafeDispatcherTrait};
use l1_guardian::mocks::mock_erc20::IMockERC20DispatcherTrait;
use l1_guardian::types::RequestStatus;
use crate::common::{
    AMOUNT, DELAY, GUARDIAN, NEW_GUARDIAN, OWNER, RECIPIENT, STRANGER, T0, VAULT_BALANCE, act_as,
    assert_reverted, request_as_owner, setup, warp,
};

#[test]
#[feature("safe_dispatcher")]
fn test_guardian_freeze_stops_spam_and_blocks_execution() {
    let env = setup();
    let id = request_as_owner(env);

    // Guardian freezes the vault in a single transaction.
    act_as(env, GUARDIAN());
    env.vault.freeze();
    assert(env.vault.is_frozen(), 'vault should be frozen');
    assert(env.vault.get_pending_unfreeze() == 0, 'no pending unfreeze');

    // New transfer requests (e.g. spam / gas-drain griefing) are blocked immediately.
    act_as(env, OWNER());
    assert_reverted(
        env.safe_vault.request_transfer(env.token.contract_address, RECIPIENT(), AMOUNT),
        errors::VAULT_FROZEN,
    );

    // Even after the delay elapses, pending transfers cannot execute while frozen.
    warp(T0 + DELAY);
    assert_reverted(env.safe_vault.execute(id), errors::VAULT_FROZEN);
    assert(env.token.balance_of(env.vault.contract_address) == VAULT_BALANCE, 'balance intact');

    // Guardian can still cancel the queued transfer while frozen.
    act_as(env, GUARDIAN());
    env.vault.cancel(id);
    assert(env.vault.get_request(id).status == RequestStatus::Cancelled, 'should cancel');
}

#[test]
#[feature("safe_dispatcher")]
fn test_freeze_access_control_and_double_freeze() {
    let env = setup();

    act_as(env, STRANGER());
    assert_reverted(env.safe_vault.freeze(), errors::NOT_OWNER_OR_GUARDIAN);

    act_as(env, OWNER());
    env.vault.freeze();
    assert_reverted(env.safe_vault.freeze(), errors::ALREADY_FROZEN);
}

#[test]
#[feature("safe_dispatcher")]
fn test_unfreeze_respects_delay_and_guardian_can_cancel() {
    let env = setup();

    act_as(env, OWNER());
    assert_reverted(env.safe_vault.propose_unfreeze(), errors::NOT_FROZEN);

    act_as(env, GUARDIAN());
    env.vault.freeze();

    // Guardian cannot propose or apply unfreeze.
    assert_reverted(env.safe_vault.propose_unfreeze(), errors::NOT_OWNER);
    assert_reverted(env.safe_vault.apply_unfreeze(), errors::NOT_OWNER);

    // Owner proposes unfreeze; guardian cancels it (e.g. key still compromised).
    act_as(env, OWNER());
    env.vault.propose_unfreeze();
    assert(env.vault.get_pending_unfreeze() == T0 + DELAY, 'unfreeze ready_at');

    act_as(env, GUARDIAN());
    env.vault.cancel_unfreeze();
    assert(env.vault.get_pending_unfreeze() == 0, 'unfreeze cancelled');
    assert(env.vault.is_frozen(), 'still frozen');

    // Owner proposes again after rotating keys; too early fails, after delay succeeds.
    act_as(env, OWNER());
    env.vault.propose_unfreeze();
    warp(T0 + DELAY - 1);
    assert_reverted(env.safe_vault.apply_unfreeze(), errors::UNFREEZE_NOT_READY);

    warp(T0 + DELAY);
    env.vault.apply_unfreeze();
    assert(!env.vault.is_frozen(), 'should be unfrozen');
    assert(env.vault.get_pending_unfreeze() == 0, 'pending cleared');

    // Normal transfers work again after unfreeze.
    let id = request_as_owner(env);
    assert(id == 1, 'request succeeds');
}

#[test]
fn test_guardian_escape_automatically_unfreezes_rogue_guardian_freeze() {
    let env = setup();

    // Compromised guardian freezes the vault to DoS the owner.
    act_as(env, GUARDIAN());
    env.vault.freeze();
    assert(env.vault.is_frozen(), 'frozen by rogue guardian');

    // Owner triggers the 7-day escape hatch; rogue guardian cannot block it.
    act_as(env, OWNER());
    env.vault.trigger_guardian_escape(NEW_GUARDIAN());
    warp(T0 + MIN_ESCAPE_PERIOD);
    env.vault.escape_guardian();

    // Guardian is replaced AND the vault is automatically unfrozen.
    assert(env.vault.get_guardian() == NEW_GUARDIAN(), 'guardian replaced');
    assert(!env.vault.is_frozen(), 'auto-unfrozen on escape');
    assert(env.vault.get_pending_unfreeze() == 0, 'pending unfreeze cleared');

    let id = request_as_owner(env);
    assert(id == 1, 'transfers restored');
}
