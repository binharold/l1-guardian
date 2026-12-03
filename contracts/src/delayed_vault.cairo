/// DelayedVault: a timelocked ERC-20 vault with a cancel-only guardian.
///
/// Every outgoing transfer is a two-step operation: `request_transfer` queues it, and
/// `execute` releases it once `delay` seconds have passed. Until then the owner or the
/// guardian can `cancel` it. Settings are protected the same way: a delay or guardian change
/// waits for the *current* delay and can be stopped by the owner or the guardian, so a thief
/// holding the owner key can neither shorten the delay nor swap the guardian on the spot.
///
/// A compromised guardian could cancel everything forever, including its own replacement.
/// The escape hatch (`trigger_guardian_escape` / `escape_guardian`) prevents that: it takes
/// `max(MIN_ESCAPE_PERIOD, delay)` and the guardian cannot cancel it.
///
/// The contract is intentionally small, has no upgrade path and no owner change: the owner is
/// expected to be an account contract that rotates its own keys.
#[starknet::contract]
pub mod DelayedVault {
    use core::num::traits::Zero;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePathEntry,
        StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address};
    use crate::errors;
    use crate::interfaces::{IDelayedVault, IERC20Dispatcher, IERC20DispatcherTrait};
    use crate::types::{
        GuardianEscape, PendingDelay, PendingGuardian, RequestStatus, TransferRequest,
    };

    /// Shortest allowed delay: 60 seconds.
    pub const MIN_DELAY: u64 = 60;
    /// Longest allowed delay: 30 days.
    pub const MAX_DELAY: u64 = 2_592_000;
    /// Shortest guardian escape: 7 days. The effective period is `max(this, delay)`.
    pub const MIN_ESCAPE_PERIOD: u64 = 604_800;

    #[storage]
    struct Storage {
        owner: ContractAddress,
        guardian: ContractAddress,
        delay: u64,
        request_count: u64,
        requests: Map<u64, TransferRequest>,
        pending_delay: PendingDelay,
        pending_guardian: PendingGuardian,
        guardian_escape: GuardianEscape,
        frozen: bool,
        pending_unfreeze: u64,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        TransferRequested: TransferRequested,
        TransferExecuted: TransferExecuted,
        TransferCancelled: TransferCancelled,
        DelayChangeProposed: DelayChangeProposed,
        DelayChanged: DelayChanged,
        DelayChangeCancelled: DelayChangeCancelled,
        GuardianChangeProposed: GuardianChangeProposed,
        GuardianChanged: GuardianChanged,
        GuardianChangeCancelled: GuardianChangeCancelled,
        GuardianEscapeTriggered: GuardianEscapeTriggered,
        GuardianEscaped: GuardianEscaped,
        GuardianEscapeCancelled: GuardianEscapeCancelled,
        VaultFrozen: VaultFrozen,
        UnfreezeProposed: UnfreezeProposed,
        VaultUnfrozen: VaultUnfrozen,
        UnfreezeCancelled: UnfreezeCancelled,
    }

    /// Raw layout (what off-chain watchers decode):
    /// keys = [selector("TransferRequested"), id]
    /// data = [token, to, amount.low, amount.high, executable_at]
    #[derive(Drop, starknet::Event)]
    pub struct TransferRequested {
        #[key]
        pub id: u64,
        pub token: ContractAddress,
        pub to: ContractAddress,
        pub amount: u256,
        pub executable_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TransferExecuted {
        #[key]
        pub id: u64,
        pub token: ContractAddress,
        pub to: ContractAddress,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TransferCancelled {
        #[key]
        pub id: u64,
        pub by: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct DelayChangeProposed {
        pub new_delay: u64,
        pub ready_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct DelayChanged {
        pub old_delay: u64,
        pub new_delay: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct DelayChangeCancelled {
        pub by: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct GuardianChangeProposed {
        pub new_guardian: ContractAddress,
        pub ready_at: u64,
    }

    /// Also implies that any pending guardian escape was discarded.
    #[derive(Drop, starknet::Event)]
    pub struct GuardianChanged {
        pub old_guardian: ContractAddress,
        pub new_guardian: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct GuardianChangeCancelled {
        pub by: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct GuardianEscapeTriggered {
        pub new_guardian: ContractAddress,
        pub ready_at: u64,
    }

    /// Also implies that any pending guardian change was discarded.
    #[derive(Drop, starknet::Event)]
    pub struct GuardianEscaped {
        pub old_guardian: ContractAddress,
        pub new_guardian: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct GuardianEscapeCancelled {
        pub by: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct VaultFrozen {
        pub by: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct UnfreezeProposed {
        pub ready_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct VaultUnfrozen {
        pub by: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct UnfreezeCancelled {
        pub by: ContractAddress,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState, owner: ContractAddress, guardian: ContractAddress, delay: u64,
    ) {
        assert(owner.is_non_zero(), errors::ZERO_OWNER);
        assert_delay_in_range(delay);
        self.owner.write(owner);
        self.guardian.write(guardian);
        self.delay.write(delay);
    }

    #[abi(embed_v0)]
    impl DelayedVaultImpl of IDelayedVault<ContractState> {
        fn request_transfer(
            ref self: ContractState, token: ContractAddress, to: ContractAddress, amount: u256,
        ) -> u64 {
            self.assert_only_owner();
            self.assert_not_frozen();
            assert(token.is_non_zero(), errors::ZERO_TOKEN);
            assert(to.is_non_zero(), errors::ZERO_RECIPIENT);
            assert(amount != 0, errors::ZERO_AMOUNT);

            let now = get_block_timestamp();
            let executable_at = now + self.delay.read();
            let id = self.request_count.read() + 1;
            self.request_count.write(id);
            self
                .requests
                .write(
                    id,
                    TransferRequest {
                        token,
                        to,
                        amount,
                        requested_at: now,
                        executable_at,
                        status: RequestStatus::Pending,
                    },
                );
            self.emit(TransferRequested { id, token, to, amount, executable_at });
            id
        }

        fn execute(ref self: ContractState, id: u64) {
            // Checks.
            self.assert_only_owner();
            self.assert_not_frozen();
            let request = self.read_request(id);
            assert(request.status == RequestStatus::Pending, errors::NOT_PENDING);
            assert(get_block_timestamp() >= request.executable_at, errors::TOO_EARLY);

            // Effects: the request is final before any external call is made.
            self.requests.entry(id).status.write(RequestStatus::Executed);
            self
                .emit(
                    TransferExecuted {
                        id, token: request.token, to: request.to, amount: request.amount,
                    },
                );

            // Interactions.
            let token = IERC20Dispatcher { contract_address: request.token };
            assert(token.transfer(request.to, request.amount), errors::TRANSFER_FAILED);
        }

        fn cancel(ref self: ContractState, id: u64) {
            let caller = self.assert_owner_or_guardian();
            let request = self.read_request(id);
            assert(request.status == RequestStatus::Pending, errors::NOT_PENDING);

            self.requests.entry(id).status.write(RequestStatus::Cancelled);
            self.emit(TransferCancelled { id, by: caller });
        }

        fn propose_delay(ref self: ContractState, new_delay: u64) {
            self.assert_only_owner();
            assert_delay_in_range(new_delay);

            let ready_at = get_block_timestamp() + self.delay.read();
            self.pending_delay.write(PendingDelay { new_delay, ready_at });
            self.emit(DelayChangeProposed { new_delay, ready_at });
        }

        fn apply_delay(ref self: ContractState) {
            self.assert_only_owner();
            let pending = self.pending_delay.read();
            assert(pending.ready_at != 0, errors::NO_PENDING_CHANGE);
            assert(get_block_timestamp() >= pending.ready_at, errors::CHANGE_NOT_READY);

            let old_delay = self.delay.read();
            self.delay.write(pending.new_delay);
            self.pending_delay.write(PendingDelay { new_delay: 0, ready_at: 0 });
            self.emit(DelayChanged { old_delay, new_delay: pending.new_delay });
        }

        fn cancel_delay_change(ref self: ContractState) {
            let caller = self.assert_owner_or_guardian();
            assert(self.pending_delay.read().ready_at != 0, errors::NO_PENDING_CHANGE);

            self.pending_delay.write(PendingDelay { new_delay: 0, ready_at: 0 });
            self.emit(DelayChangeCancelled { by: caller });
        }

        fn propose_guardian(ref self: ContractState, new_guardian: ContractAddress) {
            self.assert_only_owner();

            let ready_at = get_block_timestamp() + self.delay.read();
            self.pending_guardian.write(PendingGuardian { new_guardian, ready_at });
            self.emit(GuardianChangeProposed { new_guardian, ready_at });
        }

        fn apply_guardian(ref self: ContractState) {
            self.assert_only_owner();
            let pending = self.pending_guardian.read();
            assert(pending.ready_at != 0, errors::NO_PENDING_CHANGE);
            assert(get_block_timestamp() >= pending.ready_at, errors::CHANGE_NOT_READY);

            let old_guardian = self.guardian.read();
            self.guardian.write(pending.new_guardian);
            self.clear_pending_guardian();
            // A stale escape must not resurrect after a normal guardian change.
            self.clear_guardian_escape();
            self.emit(GuardianChanged { old_guardian, new_guardian: pending.new_guardian });
        }

        fn cancel_guardian_change(ref self: ContractState) {
            let caller = self.assert_owner_or_guardian();
            assert(self.pending_guardian.read().ready_at != 0, errors::NO_PENDING_CHANGE);

            self.clear_pending_guardian();
            self.emit(GuardianChangeCancelled { by: caller });
        }

        fn trigger_guardian_escape(ref self: ContractState, new_guardian: ContractAddress) {
            self.assert_only_owner();

            // Re-triggering restarts the full period, so it can never shorten an escape.
            let ready_at = get_block_timestamp() + self.escape_period();
            self.guardian_escape.write(GuardianEscape { new_guardian, ready_at });
            self.emit(GuardianEscapeTriggered { new_guardian, ready_at });
        }

        fn escape_guardian(ref self: ContractState) {
            self.assert_only_owner();
            let escape = self.guardian_escape.read();
            assert(escape.ready_at != 0, errors::NO_PENDING_ESCAPE);
            assert(get_block_timestamp() >= escape.ready_at, errors::ESCAPE_NOT_READY);

            let old_guardian = self.guardian.read();
            self.guardian.write(escape.new_guardian);
            self.clear_guardian_escape();
            // A stale guardian proposal must not resurrect after an escape.
            self.clear_pending_guardian();
            // A rogue guardian must never keep the vault frozen past the escape period.
            let was_frozen = self.frozen.read();
            if was_frozen || self.pending_unfreeze.read() != 0 {
                self.frozen.write(false);
                self.pending_unfreeze.write(0);
                if was_frozen {
                    self.emit(VaultUnfrozen { by: get_caller_address() });
                }
            }
            self.emit(GuardianEscaped { old_guardian, new_guardian: escape.new_guardian });
        }

        fn cancel_guardian_escape(ref self: ContractState) {
            // Owner only. If the guardian could cancel this, a compromised guardian could
            // block its own removal forever.
            self.assert_only_owner();
            assert(self.guardian_escape.read().ready_at != 0, errors::NO_PENDING_ESCAPE);

            self.clear_guardian_escape();
            self.emit(GuardianEscapeCancelled { by: get_caller_address() });
        }

        fn freeze(ref self: ContractState) {
            let caller = self.assert_owner_or_guardian();
            assert(!self.frozen.read(), errors::ALREADY_FROZEN);

            self.frozen.write(true);
            self.pending_unfreeze.write(0);
            self.emit(VaultFrozen { by: caller });
        }

        fn propose_unfreeze(ref self: ContractState) {
            self.assert_only_owner();
            assert(self.frozen.read(), errors::NOT_FROZEN);

            let ready_at = get_block_timestamp() + self.delay.read();
            self.pending_unfreeze.write(ready_at);
            self.emit(UnfreezeProposed { ready_at });
        }

        fn apply_unfreeze(ref self: ContractState) {
            self.assert_only_owner();
            assert(self.frozen.read(), errors::NOT_FROZEN);
            let ready_at = self.pending_unfreeze.read();
            assert(ready_at != 0, errors::NO_PENDING_UNFREEZE);
            assert(get_block_timestamp() >= ready_at, errors::UNFREEZE_NOT_READY);

            self.frozen.write(false);
            self.pending_unfreeze.write(0);
            self.emit(VaultUnfrozen { by: get_caller_address() });
        }

        fn cancel_unfreeze(ref self: ContractState) {
            let caller = self.assert_owner_or_guardian();
            assert(self.pending_unfreeze.read() != 0, errors::NO_PENDING_UNFREEZE);

            self.pending_unfreeze.write(0);
            self.emit(UnfreezeCancelled { by: caller });
        }

        fn get_request(self: @ContractState, id: u64) -> TransferRequest {
            self.read_request(id)
        }

        fn get_request_count(self: @ContractState) -> u64 {
            self.request_count.read()
        }

        fn get_owner(self: @ContractState) -> ContractAddress {
            self.owner.read()
        }

        fn get_guardian(self: @ContractState) -> ContractAddress {
            self.guardian.read()
        }

        fn get_delay(self: @ContractState) -> u64 {
            self.delay.read()
        }

        fn get_pending_delay(self: @ContractState) -> PendingDelay {
            self.pending_delay.read()
        }

        fn get_pending_guardian(self: @ContractState) -> PendingGuardian {
            self.pending_guardian.read()
        }

        fn get_guardian_escape(self: @ContractState) -> GuardianEscape {
            self.guardian_escape.read()
        }

        fn get_escape_period(self: @ContractState) -> u64 {
            self.escape_period()
        }

        fn is_frozen(self: @ContractState) -> bool {
            self.frozen.read()
        }

        fn get_pending_unfreeze(self: @ContractState) -> u64 {
            self.pending_unfreeze.read()
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn assert_only_owner(self: @ContractState) {
            assert(get_caller_address() == self.owner.read(), errors::NOT_OWNER);
        }

        fn assert_not_frozen(self: @ContractState) {
            assert(!self.frozen.read(), errors::VAULT_FROZEN);
        }

        /// Returns the caller so events can record who cancelled.
        fn assert_owner_or_guardian(self: @ContractState) -> ContractAddress {
            let caller = get_caller_address();
            let guardian = self.guardian.read();
            let is_guardian = guardian.is_non_zero() && caller == guardian;
            assert(caller == self.owner.read() || is_guardian, errors::NOT_OWNER_OR_GUARDIAN);
            caller
        }

        fn read_request(self: @ContractState, id: u64) -> TransferRequest {
            assert(id != 0 && id <= self.request_count.read(), errors::UNKNOWN_REQUEST);
            self.requests.read(id)
        }

        fn escape_period(self: @ContractState) -> u64 {
            let delay = self.delay.read();
            if delay > MIN_ESCAPE_PERIOD {
                delay
            } else {
                MIN_ESCAPE_PERIOD
            }
        }

        fn clear_pending_guardian(ref self: ContractState) {
            self
                .pending_guardian
                .write(PendingGuardian { new_guardian: Zero::zero(), ready_at: 0 });
        }

        fn clear_guardian_escape(ref self: ContractState) {
            self.guardian_escape.write(GuardianEscape { new_guardian: Zero::zero(), ready_at: 0 });
        }
    }

    fn assert_delay_in_range(delay: u64) {
        assert(delay >= MIN_DELAY && delay <= MAX_DELAY, errors::DELAY_OUT_OF_RANGE);
    }
}
