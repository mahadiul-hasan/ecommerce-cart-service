# Vendored contracts

These `.proto` files are copies of the master contracts
(`master/contracts/cart.proto` and `master/contracts/common.proto` in the
platform master repo). The master repo is the source of truth: do not edit
these copies directly. When a contract changes in master, re-copy the files
here in the same change so this service never drifts from the platform
contract.
