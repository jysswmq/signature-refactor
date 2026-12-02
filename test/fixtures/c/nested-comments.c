/* Runner factory: the returned pointer is called by the scheduler. */
typedef int (*StageCallback)(int, int);

int (*make_runner(
    int flags,                              /* bits */
    int (*stage)(StageCallback, int)        // stage
))(StageCallback, int) {
    return stage;
}

int run_all(int primary_stage, int count) {
    int (*runner)(StageCallback, int) = make_runner(
        2,                                  /* flags */
        primary_stage                       /* stage */
    );
    return runner(count, count);
}
