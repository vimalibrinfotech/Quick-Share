// The bridge between Kotlin and Node. Kotlin calls NodeRuntime.startNode(args); this file turns
// that into node::Start(argc, argv) from libnode.so and shows Node's console output in logcat
// (tag VELORA-NODE). The pattern follows the official nodejs-mobile Android sample.
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>

#include <atomic>
#include <cstring>
#include <string>
#include <vector>

#include "node.h"

namespace {

const char *TAG = "VELORA-NODE";

struct Pipe {
  int fds[2];
  int priority;
};
Pipe out_pipe{{-1, -1}, ANDROID_LOG_INFO};
Pipe err_pipe{{-1, -1}, ANDROID_LOG_ERROR};

// Reads what Node prints and writes it to logcat, one log entry per line.
void *forward_lines(void *arg) {
  auto *pipe = static_cast<Pipe *>(arg);
  std::string line;
  char buffer[1024];
  ssize_t count;
  while ((count = read(pipe->fds[0], buffer, sizeof buffer)) > 0) {
    for (ssize_t i = 0; i < count; i++) {
      if (buffer[i] == '\n') {
        __android_log_write(pipe->priority, TAG, line.c_str());
        line.clear();
      } else if (line.size() < 3500) {  // logcat cuts longer entries anyway
        line.push_back(buffer[i]);
      }
    }
  }
  if (!line.empty()) __android_log_write(pipe->priority, TAG, line.c_str());
  return nullptr;
}

bool redirect(Pipe &pipe_, int target_fd, FILE *stream) {
  setvbuf(stream, nullptr, _IONBF, 0);
  if (pipe(pipe_.fds) != 0) return false;
  if (dup2(pipe_.fds[1], target_fd) < 0) return false;
  pthread_t thread;
  if (pthread_create(&thread, nullptr, forward_lines, &pipe_) != 0) return false;
  pthread_detach(thread);
  return true;
}

// node::Start can only run once in a process, so a second call is refused.
std::atomic<bool> started{false};

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_online_vimalshare_velora_NodeRuntime_startNode(JNIEnv *env, jobject /* this */,
                                                    jobjectArray arguments) {
  if (started.exchange(true)) {
    __android_log_write(ANDROID_LOG_ERROR, TAG, "Node can only be started once per process.");
    return -2;
  }

  std::vector<std::string> args;
  const jsize count = env->GetArrayLength(arguments);
  for (jsize i = 0; i < count; i++) {
    auto text = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
    const char *chars = env->GetStringUTFChars(text, nullptr);
    args.emplace_back(chars);
    env->ReleaseStringUTFChars(text, chars);
    env->DeleteLocalRef(text);
  }

  // libuv wants every argument in one contiguous block of memory.
  size_t total = 0;
  for (const auto &arg : args) total += arg.size() + 1;
  std::vector<char> block(total);
  std::vector<char *> argv;
  size_t offset = 0;
  for (const auto &arg : args) {
    std::memcpy(&block[offset], arg.c_str(), arg.size() + 1);
    argv.push_back(&block[offset]);
    offset += arg.size() + 1;
  }
  argv.push_back(nullptr);

  if (!redirect(out_pipe, STDOUT_FILENO, stdout) || !redirect(err_pipe, STDERR_FILENO, stderr))
    __android_log_write(ANDROID_LOG_ERROR, TAG, "Could not send Node's output to logcat.");

  // Blocks until Node exits; block and argv stay alive for that whole time.
  return node::Start(static_cast<int>(args.size()), argv.data());
}
