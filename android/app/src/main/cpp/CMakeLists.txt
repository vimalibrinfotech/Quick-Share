cmake_minimum_required(VERSION 3.22.1)
project(velora_node CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Node itself, downloaded by `npm run android:libnode` into android/app/libnode/.
set(LIBNODE ${CMAKE_CURRENT_SOURCE_DIR}/../../../libnode)
add_library(node SHARED IMPORTED)
set_target_properties(node PROPERTIES IMPORTED_LOCATION ${LIBNODE}/bin/${ANDROID_ABI}/libnode.so)

# Our small bridge, loaded by Kotlin with System.loadLibrary("native-lib").
add_library(native-lib SHARED native-lib.cpp)
target_include_directories(native-lib PRIVATE ${LIBNODE}/include/node)
target_link_libraries(native-lib node log)
