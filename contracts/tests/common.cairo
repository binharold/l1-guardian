use l1_guardian::interfaces::{
    IDelayedVaultDispatcher, IDelayedVaultDispatcherTrait, IDelayedVaultSafeDispatcher,
};
use l1_guardian::mocks::mock_erc20::{IMockERC20Dispatcher, IMockERC20DispatcherTrait};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, start_cheat_block_timestamp_global,
    start_cheat_caller_address,
};
use starknet::{ContractAddress, SyscallResultTrait};

/// Vault delay used by most tests: one hour.
pub const DELAY: u64 = 3600;
/// Block timestamp at deployment.
pub const T0: u64 = 1_765_000_000;
/// 1,000,000 tokens with 18 decimals.
pub const VAULT_BALANCE: u256 = 1_000_000_000_000_000_000_000_000;
pub const VAULT_BALANCE_U128: u128 = 1_000_000_000_000_000_000_000_000;
/// 250,000 tokens with 18 decimals.
pub const AMOUNT: u256 = 250_000_000_000_000_000_000_000;

pub fn OWNER() -> ContractAddress {
    'OWNER'.try_into().unwrap()
}

pub fn GUARDIAN() -> ContractAddress {
    'GUARDIAN'.try_into().unwrap()
}

pub fn NEW_GUARDIAN() -> ContractAddress {
    'NEW_GUARDIAN'.try_into().unwrap()
}

pub fn STRANGER() -> ContractAddress {
    'STRANGER'.try_into().unwrap()
}

pub fn RECIPIENT() -> ContractAddress {
    'RECIPIENT'.try_into().unwrap()
}

pub fn ZERO() -> ContractAddress {
    0.try_into().unwrap()
}

#[derive(Copy, Drop)]
pub struct Env {
    pub vault: IDelayedVaultDispatcher,
    pub safe_vault: IDelayedVaultSafeDispatcher,
    pub token: IMockERC20Dispatcher,
}

pub fn vault_calldata(
    owner: ContractAddress, guardian: ContractAddress, delay: u64,
) -> Array<felt252> {
    let mut calldata = array![];
    owner.serialize(ref calldata);
    guardian.serialize(ref calldata);
    delay.serialize(ref calldata);
    calldata
}

/// Deploys a vault and returns the raw deploy result, so constructor failures can be checked.
pub fn try_deploy_vault(
    owner: ContractAddress, guardian: ContractAddress, delay: u64,
) -> starknet::SyscallResult<(ContractAddress, Span<felt252>)> {
    let class = declare("DelayedVault").unwrap_syscall().contract_class();
    class.deploy(@vault_calldata(owner, guardian, delay))
}

pub fn deploy_token() -> IMockERC20Dispatcher {
    let class = declare("MockERC20").unwrap_syscall().contract_class();
    let name: ByteArray = "Test Token";
    let symbol: ByteArray = "TST";
    let mut calldata = array![];
    name.serialize(ref calldata);
    symbol.serialize(ref calldata);
    18_u8.serialize(ref calldata);
    let (address, _) = class.deploy(@calldata).unwrap_syscall();
    IMockERC20Dispatcher { contract_address: address }
}

/// Token + vault (owner, guardian, `DELAY`) holding `VAULT_BALANCE`, at time `T0`.
pub fn setup() -> Env {
    setup_with_delay(DELAY)
}

pub fn setup_with_delay(delay: u64) -> Env {
    warp(T0);
    let token = deploy_token();
    let (vault_address, _) = try_deploy_vault(OWNER(), GUARDIAN(), delay).unwrap_syscall();
    token.mint(vault_address, VAULT_BALANCE);
    Env {
        vault: IDelayedVaultDispatcher { contract_address: vault_address },
        safe_vault: IDelayedVaultSafeDispatcher { contract_address: vault_address },
        token,
    }
}

/// Every following call to the vault comes from `caller`, until changed again.
pub fn act_as(env: Env, caller: ContractAddress) {
    start_cheat_caller_address(env.vault.contract_address, caller);
}

pub fn warp(timestamp: u64) {
    start_cheat_block_timestamp_global(timestamp);
}

/// Owner queues `AMOUNT` of the test token to `RECIPIENT()`. Leaves the caller set to owner.
pub fn request_as_owner(env: Env) -> u64 {
    act_as(env, OWNER());
    env.vault.request_transfer(env.token.contract_address, RECIPIENT(), AMOUNT)
}

/// Asserts that a safe-dispatcher call reverted with `expected` as its first panic felt.
pub fn assert_reverted<T, +Drop<T>>(result: Result<T, Array<felt252>>, expected: felt252) {
    match result {
        Result::Ok(_) => core::panic_with_felt252('expected a revert'),
        Result::Err(panic_data) => assert(*panic_data.at(0) == expected, *panic_data.at(0)),
    }
}
