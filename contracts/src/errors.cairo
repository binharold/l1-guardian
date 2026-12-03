//! Revert reasons. Each one fits in a single felt252 short string (31 bytes max), so
//! off-chain tooling can match on the exact value.

pub const NOT_OWNER: felt252 = 'Vault: caller is not owner';
pub const NOT_OWNER_OR_GUARDIAN: felt252 = 'Vault: not owner or guardian';
pub const ZERO_OWNER: felt252 = 'Vault: owner is zero';
pub const DELAY_OUT_OF_RANGE: felt252 = 'Vault: delay out of range';
pub const ZERO_TOKEN: felt252 = 'Vault: token is zero';
pub const ZERO_RECIPIENT: felt252 = 'Vault: recipient is zero';
pub const ZERO_AMOUNT: felt252 = 'Vault: amount is zero';
pub const UNKNOWN_REQUEST: felt252 = 'Vault: unknown request';
pub const NOT_PENDING: felt252 = 'Vault: request not pending';
pub const TOO_EARLY: felt252 = 'Vault: delay not elapsed';
pub const NO_PENDING_CHANGE: felt252 = 'Vault: no pending change';
pub const CHANGE_NOT_READY: felt252 = 'Vault: change not ready';
pub const NO_PENDING_ESCAPE: felt252 = 'Vault: no pending escape';
pub const ESCAPE_NOT_READY: felt252 = 'Vault: escape not ready';
pub const TRANSFER_FAILED: felt252 = 'Vault: token transfer failed';
pub const VAULT_FROZEN: felt252 = 'Vault: vault is frozen';
pub const ALREADY_FROZEN: felt252 = 'Vault: already frozen';
pub const NOT_FROZEN: felt252 = 'Vault: not frozen';
pub const NO_PENDING_UNFREEZE: felt252 = 'Vault: no pending unfreeze';
pub const UNFREEZE_NOT_READY: felt252 = 'Vault: unfreeze not ready';
