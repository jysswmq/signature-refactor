typedef int (*StageCallback)(int, int);
typedef StageCallback (*PipelineHandler)(StageCallback, int);

// ==========================================================
// Banner that mentions [typedef] and return, like a test note.
// ==========================================================
void render_pipeline(
    /* input stage */ int (*stage)(StageCallback, int), // stage comment
    PipelineHandler handler,                            /* handler comment */
    int flags                                           // flags comment
);

int (*init_system(int (*cb)(int), int flag))(int);

void process_array(void (*handlers[4])(int, int), int count);

int main(void) {
    render_pipeline(NULL, NULL, 1);
    process_array(NULL, 0);
    return 0;
}

void render_pipeline(
    int (*stage)(StageCallback, int),
    PipelineHandler handler,
    int flags
) {
    (void)stage;
    (void)handler;
    (void)flags;
}

void process_array(void (*handlers[4])(int, int), int count) {
    (void)handlers;
    (void)count;
}
