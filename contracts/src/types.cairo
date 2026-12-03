use starknet::ContractAddress;

/// Lifecycle of a transfer request.
///
/// `Pending` is the only non-final state. `Executed` and `Cancelled` are terminal.
#[derive(Copy, Drop, Serde, PartialEq, Debug, Default, starknet::Store)]
pub enum RequestStatus {
    /// No request exists under this id.
    #[default]
    None,
    /// Waiting for its delay. The owner or the guardian can still cancel it.
    Pending,
    /// The tokens have left the vault.
    Executed,
    /// Stopped by the owner or the guardian. The tokens never moved.
    Cancelled,
}

/// An outgoing transfer waiting for (or past) its delay.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct TransferRequest {
    pub token: ContractAddress,
    pub to: ContractAddress,
    pub amount: u256,
    pub requested_at: u64,
    pub executable_at: u64,
    pub status: RequestStatus,
}

/// A proposed delay change. `ready_at == 0` means nothing is pending.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PendingDelay {
    pub new_delay: u64,
    pub ready_at: u64,
}

/// A proposed guardian change. `ready_at == 0` means nothing is pending.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PendingGuardian {
    pub new_guardian: ContractAddress,
    pub ready_at: u64,
}

/// An owner-triggered guardian escape. `ready_at == 0` means no escape is in progress.
///
/// Unlike a `PendingGuardian`, the guardian cannot cancel an escape. A zero `new_guardian`
/// removes the guardian altogether.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct GuardianEscape {
    pub new_guardian: ContractAddress,
    pub ready_at: u64,
}
