using AvaloniaLanguageServer.Utilities;
using OmniSharp.Extensions.LanguageServer.Protocol.Server;

namespace AvaloniaLanguageServer.Services;

/// <summary>The folders of the workspace (all of them in a multi-root workspace), for files defined in one and used in another.</summary>
public static class WorkspaceRoots {
    public static IReadOnlyList<string> Of(ILanguageServer? server, Models.Workspace workspace) {
        var roots = new List<string>();
        try {
            // the folders now (folders can be added and removed while the server runs)
            if (server?.WorkspaceFolderManager.CurrentWorkspaceFolders is { } current) {
                roots.AddRange(current.Select(f => Utils.FromUri(f.Uri)));
            }
        } catch (Exception) {
            // the client does not support workspace folders
        }

        if (roots.Count == 0 && server?.Client.ClientSettings.WorkspaceFolders is { } initial) {
            roots.AddRange(initial.Select(f => Utils.FromUri(f.Uri)));
        }

        if (roots.Count == 0 && server?.Client.ClientSettings.RootPath is { } rootPath) {
            roots.Add(rootPath);
        }

        if (roots.Count == 0 && workspace.LastProject?.ProjectDirectory is { } project) {
            roots.Add(project);
        }

        return roots.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
    }
}
