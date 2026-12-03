use l1_guardian::delayed_vault::DelayedVault;
use l1_guardian::delayed_vault::DelayedVault::MIN_ESCAPE_PERIOD;
use l1_guardian::interfaces::IDelayedVaultDispatcherTrait;
use snforge_std::{EventSpy, EventSpyAssertionsTrait, EventSpyTrait, EventsFilterTrait, spy_events};
use starknet::ContractAddress;
use crate::common::{
    AMOUNT, DELAY, GUARDIAN, NEW_GUARDIAN, OWNER, RECIPIENT, T0, act_as, request_as_owner, setup,
    warp,
};

#[test]
fn test_transfer_lifecycle_events() {
    let env = setup();
    let vault = env.vault.contract_address;
    let token = env.token.contract_address;
    let mut spy = spy_events();

    let cancelled = request_as_owner(env);
    let executed = request_as_owner(env);
    act_as(env, GUARDIAN());
    env.vault.cancel(cancelled);
    warp(T0 + DELAY);
    act_as(env, OWNER());
    env.vault.execute(executed);

    spy
        .assert_emitted(
            @array![
                (
                    vault,
                    DelayedVault::Event::TransferRequested(
                        DelayedVault::TransferRequested {
                            id: cancelled,
                            token,
                            to: RECIPIENT(),
                            amount: AMOUNT,
                            executable_at: T0 + DELAY,
                        },
                    ),
                ),
                (
                    vault,
                    DelayedVault::Event::TransferCancelled(
                        DelayedVault::TransferCancelled { id: cancelled, by: GUARDIAN() },
                    ),
                ),
                (
                    vault,
                    DelayedVault::Event::TransferExecuted(
                        DelayedVault::TransferExecuted {
                            id: executed, token, to: RECIPIENT(), amount: AMOUNT,
                        },
                    ),
                ),
            ],
        );
}

#[test]
fn test_settings_events() {
    let env = setup();
    let vault = env.vault.contract_address;
    let mut spy = spy_events();

    act_as(env, OWNER());
    env.vault.propose_delay(DELAY * 2);
    env.vault.propose_guardian(NEW_GUARDIAN());
    warp(T0 + DELAY);
    env.vault.apply_delay();
    env.vault.apply_guardian();

    spy
        .assert_emitted(
            @array![
                (
                    vault,
                    DelayedVault::Event::DelayChangeProposed(
                        DelayedVault::DelayChangeProposed {
                            new_delay: DELAY * 2, ready_at: T0 + DELAY,
                        },
                    ),
                ),
                (
                    vault,
                    DelayedVault::Event::DelayChanged(
                        DelayedVault::DelayChanged { old_delay: DELAY, new_delay: DELAY * 2 },
                    ),
                ),
                (
                    vault,
                    DelayedVault::Event::GuardianChanged(
                        DelayedVault::GuardianChanged {
                            old_guardian: GUARDIAN(), new_guardian: NEW_GUARDIAN(),
                        },
                    ),
                ),
            ],
        );
}

// The watcher decodes raw RPC events by hand. These tests pin the exact layout it relies on
// (see watcher/src/chain/events.ts), so a contract change cannot silently break it.

#[test]
fn test_raw_layout_of_transfer_events() {
    let env = setup();
    let vault = env.vault.contract_address;
    let token: felt252 = env.token.contract_address.into();
    let mut spy = spy_events();

    let id = request_as_owner(env);
    act_as(env, GUARDIAN());
    env.vault.cancel(id);

    let (keys, data) = raw_event(ref spy, vault, 0);
    assert(keys == array![selector!("TransferRequested"), 1].span(), 'requested keys');
    let expected = array![
        token, RECIPIENT().into(), AMOUNT.low.into(), AMOUNT.high.into(), (T0 + DELAY).into(),
    ];
    assert(data == expected.span(), 'requested data');

    let (keys, data) = raw_event(ref spy, vault, 1);
    assert(keys == array![selector!("TransferCancelled"), 1].span(), 'cancelled keys');
    assert(data == array![GUARDIAN().into()].span(), 'cancelled data');
}

#[test]
fn test_raw_layout_of_settings_events() {
    let env = setup();
    let vault = env.vault.contract_address;
    let mut spy = spy_events();

    act_as(env, OWNER());
    env.vault.propose_delay(DELAY * 2);
    env.vault.propose_guardian(NEW_GUARDIAN());
    env.vault.trigger_guardian_escape(NEW_GUARDIAN());

    let (keys, data) = raw_event(ref spy, vault, 0);
    assert(keys == array![selector!("DelayChangeProposed")].span(), 'delay keys');
    assert(data == array![(DELAY * 2).into(), (T0 + DELAY).into()].span(), 'delay data');

    let (keys, data) = raw_event(ref spy, vault, 1);
    assert(keys == array![selector!("GuardianChangeProposed")].span(), 'guardian keys');
    assert(data == array![NEW_GUARDIAN().into(), (T0 + DELAY).into()].span(), 'guardian data');

    let (keys, data) = raw_event(ref spy, vault, 2);
    assert(keys == array![selector!("GuardianEscapeTriggered")].span(), 'escape keys');
    let expected = array![NEW_GUARDIAN().into(), (T0 + MIN_ESCAPE_PERIOD).into()];
    assert(data == expected.span(), 'escape data');
}

#[test]
fn test_raw_layout_of_freeze_events() {
    let env = setup();
    let vault = env.vault.contract_address;
    let mut spy = spy_events();

    act_as(env, GUARDIAN());
    env.vault.freeze();
    act_as(env, OWNER());
    env.vault.propose_unfreeze();
    act_as(env, GUARDIAN());
    env.vault.cancel_unfreeze();
    act_as(env, OWNER());
    env.vault.propose_unfreeze();
    warp(T0 + DELAY);
    env.vault.apply_unfreeze();

    let (keys, data) = raw_event(ref spy, vault, 0);
    assert(keys == array![selector!("VaultFrozen")].span(), 'frozen keys');
    assert(data == array![GUARDIAN().into()].span(), 'frozen data');

    let (keys, data) = raw_event(ref spy, vault, 1);
    assert(keys == array![selector!("UnfreezeProposed")].span(), 'unfreeze prop keys');
    assert(data == array![(T0 + DELAY).into()].span(), 'unfreeze prop data');

    let (keys, data) = raw_event(ref spy, vault, 2);
    assert(keys == array![selector!("UnfreezeCancelled")].span(), 'unfreeze cancel keys');
    assert(data == array![GUARDIAN().into()].span(), 'unfreeze cancel data');

    let (keys, data) = raw_event(ref spy, vault, 4);
    assert(keys == array![selector!("VaultUnfrozen")].span(), 'unfrozen keys');
    assert(data == array![OWNER().into()].span(), 'unfrozen data');
}

fn raw_event(
    ref spy: EventSpy, from: ContractAddress, index: u32,
) -> (Span<felt252>, Span<felt252>) {
    let events = spy.get_events().emitted_by(from);
    let (_, event) = events.events.at(index);
    (event.keys.span(), event.data.span())
}
