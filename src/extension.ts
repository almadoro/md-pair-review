import * as vscode from "vscode";
import { ReviewPanel, VIEW_TYPE } from "./panel";
import { ReviewStore } from "./review-state";

export function activate(context: vscode.ExtensionContext): void {
  const store = new ReviewStore(context.globalStorageUri.fsPath);

  const targetUri = (uri?: vscode.Uri) => uri ?? vscode.window.activeTextEditor?.document.uri;
  const open = (uri: vscode.Uri | undefined, toSide: boolean) => {
    const target = targetUri(uri);
    if (target) ReviewPanel.open(context, store, target, toSide);
    else void vscode.window.showInformationMessage("Open a Markdown file first.");
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("mdPairReview.openReview", (uri?: vscode.Uri) => open(uri, false)),
    vscode.commands.registerCommand("mdPairReview.openReviewToSide", (uri?: vscode.Uri) => open(uri, true)),

    vscode.commands.registerCommand("mdPairReview.resetReview", async (uri?: vscode.Uri) => {
      const target = targetUri(uri);
      if (!target) return;
      store.delete(target.toString());
      await ReviewPanel.forDocument(target)?.update();
    }),

    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: { uri?: string } | undefined) {
        if (state?.uri) ReviewPanel.revive(context, store, panel, vscode.Uri.parse(state.uri));
        else panel.dispose();
      },
    }),

    vscode.workspace.onDidChangeTextDocument((e) => ReviewPanel.forDocument(e.document.uri)?.scheduleUpdate()),

    vscode.window.onDidChangeTextEditorVisibleRanges((e) => ReviewPanel.forDocument(e.textEditor.document.uri)?.editorScrolled(e.textEditor)),
  );
}

export function deactivate(): void {}
