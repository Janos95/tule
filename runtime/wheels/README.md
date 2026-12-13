# Genau for Tule machines

The Linux wheels contain the Python API, its compiled extension and the license. Version 0.1.1 comes from Genau revision `d56953a0`. CPython's stable ABI lets the same wheels run in the CPU and GPU images. pip selects the architecture from this directory with the network disabled for this step.

Build new releases in the private Genau checkout with its locked Cargo dependencies. Use maturin's release build, strip symbols and target manylinux 2.28 for x86_64 and aarch64. Remap build paths, check archive contents, retain the license and run the binding tests. For a release update both Dockerfiles and the runtime test workflow to the same version. Test the three machine images with the cut and normal checks in `python/tests/test_genau.py`. Never add the Rust source or local build directories here.
