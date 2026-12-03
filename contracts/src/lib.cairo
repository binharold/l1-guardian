//! L1 Guardian contracts.
//!
//! `DelayedVault` emulates the "Deliberation" rule announced for Starknet L1 on today's
//! Starknet: every outgoing transfer waits for a delay chosen by the owner, and during that
//! window the owner or a cancel-only guardian can stop it.
//!
//! `MockERC20` is a test token. It is deployable (handy on Sepolia) but anyone can mint it:
//! never treat it as a real asset.

pub mod delayed_vault;
pub mod errors;
pub mod interfaces;
pub mod mocks;
pub mod types;
