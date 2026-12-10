#include <stdio.h>
#include <stdlib.h>

// ==========================================
// 测试点 1：多级 typedef 依赖（用于测试提取 typedef 时的依赖推导）
// ==========================================
typedef int (*StageCallback)(int, int);
typedef StageCallback (*PipelineHandler)(StageCallback, int);

typedef int (*StageCallbackType)(StageCallback, int);

// ==========================================
// 测试点 2：带注释的嵌套形参、位置重排、提取 typedef
// ==========================================
// 在这个函数上打开面板，尝试把 flags 拖到 stage 前面。
// 观察：前置注释 /* input stage */ 和尾随注释 // 阶段处理回调 是否会跟着 stage 一起移动？
// 尝试点击 stage 旁边的 [typedef] 按钮。
// 观察：新 typedef 是否插在了 PipelineHandler 之后、此函数之前？按一次 Ctrl+Z 能否全部撤销？
void render_pipeline(
    /* input stage */ StageCallbackType stage, // 阶段处理回调
    PipelineHandler handler,                            /* 管道处理器 */
    int flags                                           // 标志位
);

typedef int (*CbType)(int);

// ==========================================
// 测试点 3：返回函数指针的复杂声明
// ==========================================
// 在这个函数上打开面板，尝试修改函数名、参数名或重排参数。
// 观察：返回类型应该是只读的，但面板依然可以编辑函数名和参数。
int (*init_system(CbType cb, int flag))(int);

// ==========================================
// 测试点 4：函数指针数组形参
// ==========================================
void process_array(
    void (*handlers[4])(int, int), 
    int count
);

// ==========================================
// 测试点 5：调用处同步（验证重排实参后，这里是否跟着变）
// ==========================================
StageCallback cb_impl(int a, int b) {
    return NULL;
}

int stage_impl(StageCallback cb, int x) {
    (void)cb;
    return x;
}

StageCallback handler_impl(StageCallback cb, int x) {
    (void)x;
    return cb;
}

int main() {
    // 如果在上面的 render_pipeline 里把参数顺序换了，这里的实参顺序应该自动跟着换
    render_pipeline(stage_impl, handler_impl, 1);
    
    // 测试提取为 typedef 后，函数签名变化不影响调用处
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

typedef void (*HandlersType[4])(int, int);

void process_array(HandlersType handlers, int count) {
    (void)handlers;
    (void)count;
}