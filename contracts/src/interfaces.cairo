use starknet::ContractAddress;
use crate::types::{GuardianEscape, PendingDelay, PendingGuardian, TransferRequest};

/// A timelocked ERC-20 vault with a cancel-only guardian.
///
/// Roles:
/// - owner: the only account that can move funds or change settings. Expected to be an
///   account contract, so key rotation happens in the account (native account abstraction)
///   and the vault itself has no owner-change entry point.
/// - guardian: can only *stop* things (cancel transfers and pending setting changes). It can
///   never move funds. It may be zero (no guardian).
#[starknet::interface]
pub trait IDelayedVault<TContractState> {
    // ---------------------------------------------------------------- transfers

    /// Queues an outgoing transfer. Owner only. Returns the request id (ids start at 1).
    /// The transfer becomes executable at `now + delay`.
    fn request_transfer(
        ref self: TContractState, token: ContractAddress, to: ContractAddress, amount: u256,
    ) -> u64;

    /// Executes a pending transfer whose delay has elapsed. Owner only.
    fn execute(ref self: TContractState, id: u64);

    /// Cancels a pending transfer, before or after its delay elapsed. Owner or guardian.
    fn cancel(ref self: TContractState, id: u64);

    // ------------------------------------------------------------ delay changes

    /// Proposes a new delay. Owner only. Applicable after the *current* delay.
    fn propose_delay(ref self: TContractState, new_delay: u64);

    /// Applies the pending delay change once it is ready. Owner only.
    fn apply_delay(ref self: TContractState);

    /// Discards the pending delay change. Owner or guardian.
    fn cancel_delay_change(ref self: TContractState);

    // --------------------------------------------------------- guardian changes

    /// Proposes a new guardian (zero removes it). Owner only. Applicable after the current
    /// delay.
    fn propose_guardian(ref self: TContractState, new_guardian: ContractAddress);

    /// Applies the pending guardian change once it is ready. Owner only.
    fn apply_guardian(ref self: TContractState);

    /// Discards the pending guardian change. Owner or guardian.
    fn cancel_guardian_change(ref self: TContractState);

    // --------------------------------------------------------- guardian escape

    /// Starts the escape hatch against a misbehaving guardian. Owner only. Completes after
    /// `get_escape_period()`, and the guardian cannot cancel it. A zero `new_guardian`
    /// removes the guardian.
    fn trigger_guardian_escape(ref self: TContractState, new_guardian: ContractAddress);

    /// Completes a ready escape: replaces (or removes) the guardian. Owner only.
    fn escape_guardian(ref self: TContractState);

    /// Aborts an escape in progress. Owner only: deliberately not the guardian.
    fn cancel_guardian_escape(ref self: TContractState);

    // -------------------------------------------------------- emergency freeze

    /// Pauses new transfer requests and executions in a single transaction, stopping
    /// spam/gas-drain griefing or in-flight thefts while keys are rotated. Owner or guardian.
    fn freeze(ref self: TContractState);

    /// Proposes unfreezing the vault. Owner only. Applicable after the current delay.
    fn propose_unfreeze(ref self: TContractState);

    /// Completes a ready unfreeze proposal. Owner only.
    fn apply_unfreeze(ref self: TContractState);

    /// Cancels a pending unfreeze proposal. Owner or guardian.
    fn cancel_unfreeze(ref self: TContractState);

    // -------------------------------------------------------------------- views

    fn get_request(self: @TContractState, id: u64) -> TransferRequest;
    fn get_request_count(self: @TContractState) -> u64;
    fn get_owner(self: @TContractState) -> ContractAddress;
    fn get_guardian(self: @TContractState) -> ContractAddress;
    fn get_delay(self: @TContractState) -> u64;
    fn get_pending_delay(self: @TContractState) -> PendingDelay;
    fn get_pending_guardian(self: @TContractState) -> PendingGuardian;
    fn get_guardian_escape(self: @TContractState) -> GuardianEscape;
    /// `max(MIN_ESCAPE_PERIOD, delay)`: an escape is never faster than any other change.
    fn get_escape_period(self: @TContractState) -> u64;
    fn is_frozen(self: @TContractState) -> bool;
    /// Ready timestamp of a pending unfreeze, or `0` when none is queued.
    fn get_pending_unfreeze(self: @TContractState) -> u64;
}

/// The subset of ERC-20 the vault relies on.
#[starknet::interface]
pub trait IERC20<TContractState> {
    fn balance_of(self: @TContractState, account: ContractAddress) -> u256;
    fn transfer(ref self: TContractState, recipient: ContractAddress, amount: u256) -> bool;
}
