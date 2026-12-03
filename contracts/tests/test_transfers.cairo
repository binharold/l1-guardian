use l1_guardian::delayed_vault::DelayedVault::{MAX_DELAY, MIN_DELAY};
use l1_guardian::errors;
use l1_guardian::interfaces::{IDelayedVaultDispatcherTrait, IDelayedVaultSafeDispatcherTrait};
use l1_guardian::mocks::mock_erc20::IMockERC20DispatcherTrait;
use l1_guardian::types::RequestStatus;
use crate::common::{
    AMOUNT, DELAY, GUARDIAN, OWNER, RECIPIENT, STRANGER, T0, VAULT_BALANCE, VAULT_BALANCE_U128,
    ZERO, act_as, assert_reverted, request_as_owner, setup, setup_with_delay, warp,
};

#[test]
fn test_request_records_a_pending_transfer() {
    let env = setup();
    let id = request_as_owner(env);

    assert_eq!(id, 1);
    assert_eq!(env.vault.get_request_count(), 1);
    let request = env.vault.get_request(id);
    assert_eq!(request.token, env.token.contract_address);
    assert_eq!(request.to, RECIPIENT());
    assert_eq!(request.amount, AMOUNT);
    assert_eq!(request.requested_at, T0);
    assert_eq!(request.executable_at, T0 + DELAY);
    assert_eq!(request.status, RequestStatus::Pending);
    // Nothing has moved yet.
    assert_eq!(env.token.balance_of(env.vault.contract_address), VAULT_BALANCE);
}

#[test]
fn test_execute_succeeds_once_delay_has_elapsed() {
    let env = setup();
    let id = request_as_owner(env);

    warp(T0 + DELAY);
    env.vault.execute(id);

    assert_eq!(env.token.balance_of(RECIPIENT()), AMOUNT);
    assert_eq!(env.token.balance_of(env.vault.contract_address), VAULT_BALANCE - AMOUNT);
    assert_eq!(env.vault.get_request(id).status, RequestStatus::Executed);
}

#[test]
#[should_panic(expected: 'Vault: delay not elapsed')]
fn test_execute_before_delay_fails() {
    let env = setup();
    let id = request_as_owner(env);

    warp(T0 + DELAY - 1);
    env.vault.execute(id);
}

#[test]
fn test_guardian_can_cancel() {
    let env = setup();
    let id = request_as_owner(env);

    act_as(env, GUARDIAN());
    env.vault.cancel(id);

    assert_eq!(env.vault.get_request(id).status, RequestStatus::Cancelled);
}

#[test]
fn test_guardian_can_cancel_after_delay_until_executed() {
    // The window only closes when the owner actually executes.
    let env = setup();
    let id = request_as_owner(env);

    warp(T0 + DELAY * 5);
    act_as(env, GUARDIAN());
    env.vault.cancel(id);

    assert_eq!(env.vault.get_request(id).status, RequestStatus::Cancelled);
}

#[test]
fn test_owner_can_cancel() {
    let env = setup();
    let id = request_as_owner(env);

    env.vault.cancel(id);

    assert_eq!(env.vault.get_request(id).status, RequestStatus::Cancelled);
}

#[test]
#[feature("safe_dispatcher")]
fn test_cancelled_transfer_cannot_be_executed() {
    let env = setup();
    let id = request_as_owner(env);
    act_as(env, GUARDIAN());
    env.vault.cancel(id);

    warp(T0 + DELAY * 10);
    act_as(env, OWNER());
    assert_reverted(env.safe_vault.execute(id), errors::NOT_PENDING);

    assert_eq!(env.token.balance_of(RECIPIENT()), 0);
    assert_eq!(env.token.balance_of(env.vault.contract_address), VAULT_BALANCE);
}

#[test]
#[should_panic(expected: 'Vault: caller is not owner')]
fn test_guardian_cannot_request_transfer() {
    let env = setup();

    act_as(env, GUARDIAN());
    env.vault.request_transfer(env.token.contract_address, GUARDIAN(), AMOUNT);
}

#[test]
#[should_panic(expected: 'Vault: caller is not owner')]
fn test_stranger_cannot_request_transfer() {
    let env = setup();

    act_as(env, STRANGER());
    env.vault.request_transfer(env.token.contract_address, STRANGER(), AMOUNT);
}

#[test]
#[should_panic(expected: 'Vault: caller is not owner')]
fn test_guardian_cannot_execute() {
    let env = setup();
    let id = request_as_owner(env);

    warp(T0 + DELAY);
    act_as(env, GUARDIAN());
    env.vault.execute(id);
}

#[test]
#[should_panic(expected: 'Vault: not owner or guardian')]
fn test_stranger_cannot_cancel() {
    let env = setup();
    let id = request_as_owner(env);

    act_as(env, STRANGER());
    env.vault.cancel(id);
}

#[test]
#[feature("safe_dispatcher")]
fn test_executed_transfer_is_final() {
    let env = setup();
    let id = request_as_owner(env);
    warp(T0 + DELAY);
    env.vault.execute(id);

    assert_reverted(env.safe_vault.execute(id), errors::NOT_PENDING);
    act_as(env, GUARDIAN());
    assert_reverted(env.safe_vault.cancel(id), errors::NOT_PENDING);
    assert_eq!(env.token.balance_of(RECIPIENT()), AMOUNT);
}

#[test]
#[feature("safe_dispatcher")]
fn test_request_input_validation() {
    let env = setup();
    let token = env.token.contract_address;
    act_as(env, OWNER());

    assert_reverted(env.safe_vault.request_transfer(token, RECIPIENT(), 0), errors::ZERO_AMOUNT);
    assert_reverted(env.safe_vault.request_transfer(token, ZERO(), AMOUNT), errors::ZERO_RECIPIENT);
    assert_reverted(
        env.safe_vault.request_transfer(ZERO(), RECIPIENT(), AMOUNT), errors::ZERO_TOKEN,
    );
    assert_eq!(env.vault.get_request_count(), 0);
}

#[test]
#[feature("safe_dispatcher")]
fn test_unknown_request_ids_are_rejected() {
    let env = setup();
    let id = request_as_owner(env);

    assert_reverted(env.safe_vault.execute(0), errors::UNKNOWN_REQUEST);
    assert_reverted(env.safe_vault.execute(id + 1), errors::UNKNOWN_REQUEST);
    assert_reverted(env.safe_vault.cancel(id + 1), errors::UNKNOWN_REQUEST);
    assert_reverted(env.safe_vault.get_request(id + 1), errors::UNKNOWN_REQUEST);
}

#[test]
#[feature("safe_dispatcher")]
fn test_failed_token_transfer_reverts_everything() {
    let env = setup();
    let id = request_as_owner(env);
    env.token.set_transfer_should_fail(true);

    warp(T0 + DELAY);
    assert_reverted(env.safe_vault.execute(id), errors::TRANSFER_FAILED);
    // The status change was rolled back with the failed call.
    assert_eq!(env.vault.get_request(id).status, RequestStatus::Pending);
    assert_eq!(env.token.balance_of(env.vault.contract_address), VAULT_BALANCE);

    env.token.set_transfer_should_fail(false);
    env.vault.execute(id);
    assert_eq!(env.token.balance_of(RECIPIENT()), AMOUNT);
}

#[test]
fn test_requests_are_independent() {
    let env = setup();
    let first = request_as_owner(env);
    let second = request_as_owner(env);
    let third = request_as_owner(env);
    assert_eq!((first, second, third), (1, 2, 3));

    act_as(env, GUARDIAN());
    env.vault.cancel(second);

    warp(T0 + DELAY);
    act_as(env, OWNER());
    env.vault.execute(first);
    env.vault.execute(third);

    assert_eq!(env.vault.get_request(first).status, RequestStatus::Executed);
    assert_eq!(env.vault.get_request(second).status, RequestStatus::Cancelled);
    assert_eq!(env.vault.get_request(third).status, RequestStatus::Executed);
    assert_eq!(env.token.balance_of(RECIPIENT()), AMOUNT * 2);
}

#[test]
#[fuzzer]
#[feature("safe_dispatcher")]
fn test_fuzz_execution_waits_exactly_the_delay(delay_seed: u64, amount_seed: u128) {
    let delay = MIN_DELAY + delay_seed % (MAX_DELAY - MIN_DELAY + 1);
    let amount: u256 = (amount_seed % VAULT_BALANCE_U128 + 1).into();
    let env = setup_with_delay(delay);
    act_as(env, OWNER());
    let id = env.vault.request_transfer(env.token.contract_address, RECIPIENT(), amount);

    warp(T0 + delay - 1);
    assert_reverted(env.safe_vault.execute(id), errors::TOO_EARLY);

    warp(T0 + delay);
    env.vault.execute(id);
    assert_eq!(env.token.balance_of(RECIPIENT()), amount);
}
