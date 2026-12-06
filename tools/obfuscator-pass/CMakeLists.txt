# ts2vault's own LLVM obfuscation pass plugin.
#
# Builds a shared library (New-PassManager plugin) against stock LLVM. The LLVM
# used here MUST match the major.minor of the rustc that will load the plugin
# (rustc -Zllvm-plugins). See tools/docker for a pinned, reproducible build.
#
#   cmake -S tools/obfuscator-pass -B build/obf \
#         -DLLVM_DIR=$(llvm-config --cmakedir) -DCMAKE_BUILD_TYPE=Release
#   cmake --build build/obf
#
# Output: libTs2VaultObfuscator.so (Linux) / .dylib (macOS).

cmake_minimum_required(VERSION 3.20)
project(Ts2VaultObfuscator LANGUAGES CXX)

find_package(LLVM REQUIRED CONFIG)
message(STATUS "Using LLVM ${LLVM_PACKAGE_VERSION} from ${LLVM_DIR}")

list(APPEND CMAKE_MODULE_PATH "${LLVM_CMAKE_DIR}")
include(AddLLVM)

separate_arguments(LLVM_DEFINITIONS_LIST NATIVE_COMMAND "${LLVM_DEFINITIONS}")
add_definitions(${LLVM_DEFINITIONS_LIST})

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# LLVM is typically built without RTTI; match it or linking/loading breaks.
if(NOT LLVM_ENABLE_RTTI)
  add_compile_options(-fno-rtti)
endif()
# We deliberately use the stable BranchInst API (Create/isUnconditional/
# getCondition), which LLVM 23 marks deprecated in favor of UncondBrInst/
# CondBrInst. Silence that specific churn-y warning; the API still works.
add_compile_options(-Wno-deprecated-declarations)

# Build a dlopen-loadable module directly (portable out-of-tree pattern that
# doesn't depend on being inside the LLVM source tree the way
# add_llvm_pass_plugin does). We link no LLVM libs: the plugin is loaded into a
# process that already has LLVM, and symbols resolve at dlopen time.
add_library(Ts2VaultObfuscator MODULE
  src/Ts2VaultObfuscator.cpp
  src/Flattening.cpp
  src/BogusControlFlow.cpp
  src/SubstituteInstr.cpp
)
target_include_directories(Ts2VaultObfuscator SYSTEM PRIVATE ${LLVM_INCLUDE_DIRS})

set_target_properties(Ts2VaultObfuscator PROPERTIES
  PREFIX "lib"              # -> libTs2VaultObfuscator.so
)
# NB: do NOT set hidden visibility here — the plugin entry point
# `llvmGetPassPluginInfo` must stay dlsym-visible (default visibility). It is
# marked default explicitly in the source regardless.
# Allow unresolved LLVM symbols at link time (resolved by the loading rustc).
if(APPLE)
  target_link_options(Ts2VaultObfuscator PRIVATE -undefined dynamic_lookup)
endif()
